import { test } from "node:test"
import assert from "node:assert/strict"
import { sanitizeGeneratedTitle, titleFromText } from "../src/lib/session-title.ts"

test("titleFromText arma un nombre corto y nunca queda vacío", () => {
  assert.equal(titleFromText("Arreglar el login de la aplicación"), "Arreglar el login de la aplicación")
  const long = titleFromText("Necesito investigar proveedores de inferencia baratos para mi harness")
  assert.ok(long.length <= 60)
  assert.ok(long.endsWith("…"))
  assert.equal(titleFromText("```js\nconsole.log(1)\n```"), "Nueva conversación")
  assert.equal(titleFromText("   "), "Nueva conversación")
})

test("sanitizeGeneratedTitle limpia y valida la salida del modelo", () => {
  assert.equal(sanitizeGeneratedTitle('"Proveedores de inferencia baratos"'), "Proveedores de inferencia baratos")
  assert.equal(sanitizeGeneratedTitle("**Título con markdown**"), "Título con markdown")
  assert.equal(sanitizeGeneratedTitle("ab"), null)
})
