// Blocking, same-origin head script. Apply preferences before the first paint.
try {
  if (localStorage.getItem('anglersspot.theme') === 'dark')
    document.documentElement.dataset.theme = 'dark'
  if (localStorage.getItem('anglersspot.language') === 'sr-Latn')
    document.documentElement.lang = 'sr-Latn'
} catch {
  // A private browser may deny storage. The HTML defaults remain usable.
}
