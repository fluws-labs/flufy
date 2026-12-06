/** Título determinista a partir del primer mensaje: garantiza un nombre aunque falle el modelo. */
export function titleFromText(text: string): string {
  const source = (text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[#>*_~\[\]()]/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean) ?? ""
  const words = source.split(" ").slice(0, 8).join(" ").trim()
  if (!words) return "Nueva conversación"
  const short = words.length > 60 ? `${words.slice(0, 57).trimEnd()}…` : words
  return short.charAt(0).toUpperCase() + short.slice(1)
}

/** Limpia la respuesta del modelo y la valida; devuelve null si no sirve como título. */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const line = (raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) ?? ""
  let title = line.replace(/^["'`*#\s]+/, "").replace(/["'`*.\s]+$/, "").replace(/\s+/g, " ").trim()
  if (title.length < 3) return null
  if (title.length > 60) title = `${title.slice(0, 57).trimEnd()}…`
  return title
}
