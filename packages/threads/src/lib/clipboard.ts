// One copy path with three results (XTRM-1162 item 5, reused by the draft per the #529 review): the
// clipboard is unavailable (an insecure origin), it refused, or the text was copied. Each is said.
export async function copyText(text: string, notice?: (message: string) => void): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
  if (!clipboard?.writeText) {
    notice?.("Copy failed: the clipboard is not available here")
    return false
  }
  try {
    await clipboard.writeText(text)
    notice?.(`Copied ${text.length > 60 ? `${text.slice(0, 59)}…` : text}`)
    return true
  } catch {
    notice?.("Copy failed: the browser refused the clipboard")
    return false
  }
}
