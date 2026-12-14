"""E-mail notifications, sent from the worker so HTTP requests are never blocked.

Enqueue through app.services.jobs.enqueue_email after the business transaction commits.

Backends (EMAIL_BACKEND, D19): ``smtp`` (default; Mailpit in Docker Compose) or ``brevo``
(Brevo transactional e-mail REST API over HTTPS, for hosted deployments). Credentials are read
from the worker's own configuration; job arguments carry only the recipient, subject and body.

Brevo failures are classified:

* ``RetryableEmailError`` - timeouts, connection errors, HTTP 408/429 and 5xx. The job fails and
  RQ retries it according to its ``Retry`` policy.
* ``PermanentEmailError`` - any other 4xx (bad request or recipient, invalid key, sender not
  verified, no credits). Retrying cannot help, so remaining retries are cancelled and the job
  goes straight to the failed registry.

* Unconfirmed 2xx responses stop retries for manual reconciliation. A lost response can
  still lead to duplicates on transport retries. This sender has no deduplication.

Keep errors free of provider text and message data. RQ persists tracebacks in Redis.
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


class UncertainEmailError(EmailError):
    """The provider may have accepted the message. Check its logs before resending."""


def send_email(to: str, subject: str, body: str) -> None:
    cfg = current_app.config
    # RQ 2.6 persists the job hash before calling the task and leaves it persistent
    # on delayed retry. Restore the helper's TTL before I/O, even if the worker dies.
    job = get_current_job()
    if job is not None and job.ttl and job.ttl > (job.timeout or 0):
        job.connection.expire(job.key, job.ttl)
    if cfg.get("EMAIL_BACKEND", "smtp") != "brevo":
        try:
            _send_smtp(cfg, to, subject, body)
        except (OSError, ValueError, TypeError, RuntimeError):
            # SMTPRecipientsRefused and server replies can include private data.
            raise RetryableEmailError("SMTP send failed") from None
        return
    try:
        _send_brevo(cfg, to, subject, body)
    except (PermanentEmailError, UncertainEmailError) as exc:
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
        resp = requests.post(
            BREVO_URL, json=payload, headers=headers, timeout=BREVO_TIMEOUT, allow_redirects=False
        )
    except requests.Timeout:
        # The message may still have been accepted: a retry can deliver it twice (see above).
        raise RetryableEmailError("Brevo request timed out") from None
    except requests.RequestException:
        raise RetryableEmailError("Brevo request failed") from None

    if 200 <= resp.status_code < 300:
        try:
            data = resp.json()
        except (ValueError, RecursionError):
            data = None
        message_id = data.get("messageId") if isinstance(data, dict) else None
        if (
            resp.status_code != 201
            or not isinstance(message_id, str)
            or not message_id.isprintable()
            or not re.fullmatch(r"\S+", message_id)
        ):
            raise UncertainEmailError("Brevo acceptance unconfirmed. Check transactional logs")
        log.info("e-mail accepted by Brevo (HTTP 201)")
        return
    # Use only local categories. Even a provider's "code" field can contain arbitrary text.
    category = {
        400: "invalid request",
        401: "authentication failed",
        402: "payment required",
        403: "access denied",
        408: "request timeout",
        429: "rate limited",
    }.get(resp.status_code, "provider error" if resp.status_code >= 500 else "unexpected response")
    message = f"Brevo returned HTTP {resp.status_code} ({category})"
    if resp.status_code in (408, 429) or resp.status_code >= 500:
        raise RetryableEmailError(message)
    raise PermanentEmailError(message)


def _cancel_retries(exc: Exception) -> None:
    job = get_current_job()
    if job is not None and job.retries_left:
        log.warning("e-mail job %s: %s (retries cancelled)", job.id, exc)
        job.retries_left = 0
