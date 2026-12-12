"""E-mail notifications, sent from the worker so HTTP requests are never blocked.

Enqueue from the Engine, e.g.:
    get_queue().enqueue("app.tasks.email.send_email", to, subject, body,
                        retry=Retry(max=3, interval=[10, 30, 60]))

Backends (EMAIL_BACKEND, D19): ``smtp`` (default; Mailpit in Docker Compose) or ``brevo``
(Brevo transactional e-mail REST API over HTTPS, for hosted deployments). Credentials are read
from the worker's own configuration; job arguments carry only the recipient, subject and body.

Brevo failures are classified:

* ``RetryableEmailError`` - timeouts, connection errors, HTTP 408/429 and 5xx. The job fails and
  RQ retries it according to its ``Retry`` policy.
* ``PermanentEmailError`` - any other 4xx (bad request or recipient, invalid key, sender not
  verified, no credits). Retrying cannot help, so remaining retries are cancelled and the job
  goes straight to the failed registry.

Duplicate delivery: Brevo has no idempotency key. If Brevo accepts a message but the response
is lost (read timeout, connection reset, worker killed before the job is marked finished), the
retry sends it again. Notifications must therefore tolerate an occasional duplicate.

Nothing here logs credentials, request headers, subjects or bodies; exception messages contain
only the HTTP status and Brevo's error code, because RQ stores them in Redis.
"""

import logging
import re
import smtplib
from email.message import EmailMessage

import requests
from flask import current_app
from rq import get_current_job

log = logging.getLogger(__name__)

BREVO_URL = "https://api.brevo.com/v3/smtp/email"
BREVO_TIMEOUT = (5, 15)  # seconds: connect, read
_ADDRESS = re.compile(r"[^@\s<>\"]+@[^@\s<>\"]+")


class EmailError(RuntimeError):
    """Sending failed. The message never contains credentials or e-mail contents."""


class RetryableEmailError(EmailError):
    """Temporary failure; a later attempt may succeed."""


class PermanentEmailError(EmailError):
    """Failure that a retry cannot fix."""


def send_email(to: str, subject: str, body: str) -> None:
    cfg = current_app.config
    if cfg.get("EMAIL_BACKEND", "smtp") != "brevo":
        _send_smtp(cfg, to, subject, body)
        return
    try:
        _send_brevo(cfg, to, subject, body)
    except PermanentEmailError as exc:
        _cancel_retries(exc)
        raise


def _send_smtp(cfg, to: str, subject: str, body: str) -> None:
    msg = EmailMessage()
    msg["From"] = cfg["MAIL_FROM"]
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)

    with smtplib.SMTP(cfg["SMTP_HOST"], cfg["SMTP_PORT"], timeout=10) as smtp:
        if cfg["SMTP_USE_TLS"]:
            smtp.starttls()
        if cfg["SMTP_USER"]:
            smtp.login(cfg["SMTP_USER"], cfg["SMTP_PASSWORD"])
        smtp.send_message(msg)


def _send_brevo(cfg, to: str, subject: str, body: str) -> None:
    if not isinstance(to, str) or not _ADDRESS.fullmatch(to.strip()):
        raise PermanentEmailError("recipient is not a valid e-mail address")
    payload = {
        "sender": {"email": cfg["BREVO_SENDER_EMAIL"], "name": cfg["BREVO_SENDER_NAME"]},
        "to": [{"email": to.strip()}],
        "subject": subject,
        "textContent": body,
    }
    headers = {"api-key": cfg["BREVO_API_KEY"], "accept": "application/json"}
    try:
        resp = requests.post(BREVO_URL, json=payload, headers=headers, timeout=BREVO_TIMEOUT)
    except requests.Timeout:
        # The message may still have been accepted: a retry can deliver it twice (see above).
        raise RetryableEmailError("Brevo request timed out") from None
    except requests.RequestException as exc:
        raise RetryableEmailError(f"Brevo request failed: {exc.__class__.__name__}") from None

    if 200 <= resp.status_code < 300:
        log.info("e-mail accepted by Brevo (HTTP %s)", resp.status_code)
        return
    try:
        code = str(resp.json().get("code", ""))[:64]
    except (ValueError, AttributeError):
        code = ""
    message = f"Brevo returned HTTP {resp.status_code}" + (f" ({code})" if code else "")
    if resp.status_code in (408, 429) or resp.status_code >= 500:
        raise RetryableEmailError(message)
    raise PermanentEmailError(message)


def _cancel_retries(exc: Exception) -> None:
    job = get_current_job()
    if job is not None and job.retries_left:
        log.warning("e-mail job %s failed permanently (%s); retries cancelled", job.id, exc)
        job.retries_left = 0
