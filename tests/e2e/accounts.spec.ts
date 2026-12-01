import { expect, test, type Page } from "@playwright/test"

// All credentials, IPC and provider HTTP calls are simulated; never touches auth.json.
async function setup(page: Page, initial: string[] = []) {
  const accounts = new Set(initial)
  const mutations: string[] = []
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined } })
    let next = 0
    const callbacks = new Map()
    Object.assign(window, { __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: (fn: unknown) => { callbacks.set(++next, fn); return next },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "server_config") return { url: `${location.origin}/test-oc`, username: "test", password: "test", worktree: "" }
        if (cmd === "auth_entries") return fetch("/test-auth").then((r) => r.json())
        if (cmd === "validate_opencode_key") { if (args.key !== "test-go-key") throw "OpenCode Go rechazó la clave"; return null }
        if (cmd === "set_opencode_zen") { await fetch(`/test-zen?enabled=${args.enabled ? 1 : 0}`, { method: "POST" }); return null }
        if (cmd === "recent_projects" || cmd === "live_busy_sessions" || cmd === "routines_list") return []
        if (cmd === "plugin:event|listen") return ++next
        if (cmd.startsWith("plugin:window|is_")) return false
        return null
      },
    } })
  })
  await page.route("**/test-auth", (route) => route.fulfill({ json: [...accounts].map((id) => ({ id, kind: id === "openai" ? "oauth" : "api" })) }))
  await page.route("**/test-zen*", (route) => {
    const enabled = new URL(route.request().url()).searchParams.get("enabled") === "1"
    mutations.push(`${enabled ? "PUT" : "DELETE"} opencode`)
    if (enabled) accounts.add("opencode")
    else accounts.delete("opencode")
    return route.fulfill({ json: true })
  })
  await page.route("**/test-oc/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/test-oc", "")
    if (path === "/event") return route.fulfill({ contentType: "text/event-stream", body: 'data: {"type":"server.connected","properties":{}}\n\n' })
    if (path.startsWith("/auth/")) {
      const id = path.split("/").pop()!
      mutations.push(`${route.request().method()} ${id}`)
      if (route.request().method() === "DELETE") accounts.delete(id)
      else accounts.add(id)
      return route.fulfill({ json: true })
    }
    if (path === "/provider/openai/oauth/authorize") return route.fulfill({ json: { url: "https://example.test/login", method: "code", instructions: "Enter code: TEST-CODE" } })
    if (path === "/provider/openai/oauth/callback") { accounts.add("openai"); return route.fulfill({ json: true }) }
    if (path === "/config/providers") return route.fulfill({ json: { providers: [
      // The engine includes free models even without an account: they must not bypass onboarding.
      { id: "opencode", name: "OpenCode", source: "custom", options: { apiKey: "public" }, models: { free: { id: "free", name: "Free" } } },
      ...[...accounts].map((id) => ({
        id,
        name: id === "openai" ? "ChatGPT" : id === "opencode" ? "OpenCode Zen" : id === "commandcode" ? "Command Code" : "OpenCode Go",
        source: "api",
        options: { apiKey: id === "openai" ? "opencode-oauth-dummy-key" : "test" },
        models: id === "opencode"
          ? { "zen-free": { id: "zen-free", name: "Zen Free", cost: { input: 0, output: 0 } }, "zen-paid": { id: "zen-paid", name: "Zen Paid", cost: { input: 5, output: 30 } } }
          : id === "commandcode"
            ? { deepseek: { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" } }
            : { model: { id: `${id}-model`, name: `${id} model` } },
      })),
    ] } })
    return route.fulfill({ json: path === "/session/status" ? {} : [] })
  })
  await page.goto("/")
  return { accounts, mutations }
}

test("sin cuentas exige una; key inválida no se guarda; OpenCode solo habilita continuar", async ({ page }) => {
  const { mutations } = await setup(page)
  await expect(page.getByRole("heading", { name: "Bienvenido a Flufy" })).toBeVisible()
  const proceed = page.getByRole("button", { name: "Continuar con Flufy" })
  await expect(proceed).toBeDisabled()
  await page.getByLabel("API key de OpenCode Go").fill("invalid-test-key")
  await page.getByRole("button", { name: "Conectar OpenCode", exact: true }).click()
  await expect(page.getByText("OpenCode Go rechazó la clave")).toBeVisible()
  expect(mutations).toEqual([])
  await page.getByLabel("API key de OpenCode Go").fill("test-go-key")
  await page.getByRole("button", { name: "Conectar OpenCode", exact: true }).click()
  await expect(proceed).toBeEnabled()
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("opencode-go/opencode-go-model")
  await expect(page.getByLabel("API key de OpenCode Go")).toHaveValue("")
  expect(mutations).toEqual(["PUT opencode-go"])
  await proceed.click()
  await expect(page.locator(".no-project").getByRole("button", { name: "Abrir carpeta" })).toBeVisible()
})

test("ChatGPT solo puede continuar sin key de OpenCode", async ({ page }) => {
  const { mutations } = await setup(page)
  await page.getByRole("button", { name: "Con un código", exact: true }).click()
  await expect(page.getByRole("button", { name: "Continuar con Flufy" })).toBeEnabled()
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("openai/openai-model")
  expect(mutations).toEqual([])
})

test("Command Code permite continuar con su propio modelo y quitar la clave", async ({ page }) => {
  const { mutations } = await setup(page)
  const key = page.locator("#key-commandcode")
  const form = page.locator(".accounts-key-form").filter({ has: key })
  await expect(key).toHaveAttribute("type", "password")
  await key.fill("fake-commandcode-key")
  await form.getByRole("button", { name: "Conectar", exact: true }).click()
  await expect(key).toHaveValue("")
  const proceed = page.getByRole("button", { name: "Continuar con Flufy" })
  await expect(proceed).toBeEnabled()
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("commandcode/deepseek/deepseek-v4.1-flash")
  const row = page.locator(".accounts-list li").filter({ hasText: "Command Code" })
  await row.getByRole("button", { name: "Quitar", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Quitar", exact: true }).click()
  await expect(proceed).toBeDisabled()
  expect(mutations).toEqual(["PUT commandcode", "DELETE commandcode"])
})

test("ambos: selecciona cualquiera, quitar el activo pasa al restante; quitar último vuelve al onboarding", async ({ page }) => {
  await setup(page, ["openai", "opencode-go"])
  await page.getByRole("button", { name: "Cuentas de IA", exact: true }).click()
  await page.getByLabel("Elegí el modelo que querés usar").selectOption("opencode-go/opencode-go-model")
  const goRow = page.locator(".accounts-list li").filter({ hasText: "OpenCode Go" })
  await goRow.getByRole("button", { name: "Quitar", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Quitar", exact: true }).click()
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("openai/openai-model")
  await page.getByRole("button", { name: "Cerrar sesión", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Desconectar", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Bienvenido a Flufy" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Continuar con Flufy" })).toBeDisabled()
})

test("Zen: el interruptor agrega y quita el proveedor sin repetir la clave", async ({ page }) => {
  const { mutations } = await setup(page, ["opencode-go", "opencode"])
  await page.getByRole("button", { name: "Cuentas de IA", exact: true }).click()
  const zen = page.getByRole("switch", { name: "Incluir OpenCode Zen (pago por token)" })
  await expect(zen).toHaveAttribute("aria-checked", "true")
  await zen.click()
  await expect(zen).toHaveAttribute("aria-checked", "false")
  expect(mutations).toEqual(["DELETE opencode"])
  await zen.click()
  await expect(zen).toHaveAttribute("aria-checked", "true")
  expect(mutations).toEqual(["DELETE opencode", "PUT opencode"])
})

test("Zen: por defecto solo lista los modelos gratuitos, el interruptor muestra todos", async ({ page }) => {
  await setup(page, ["opencode-go", "opencode"])
  await page.getByRole("button", { name: "Cuentas de IA", exact: true }).click()
  const select = page.getByLabel("Elegí el modelo que querés usar")
  await expect(select).toContainText("Zen Free")
  await expect(select).not.toContainText("Zen Paid")
  await page.getByRole("switch", { name: "Solo modelos gratuitos de Zen" }).click()
  await expect(select).toContainText("Zen Paid")
})


test("Zen se conecta solo y conectar Go después conserva su clave independiente", async ({ page }) => {
  const { accounts, mutations } = await setup(page)
  await page.getByLabel("API key de OpenCode Zen").fill("test-zen-only-key")
  await page.getByRole("button", { name: "Conectar OpenCode Zen", exact: true }).click()
  await expect(page.getByRole("button", { name: "Continuar con Flufy" })).toBeEnabled()
  await expect(page.getByLabel("API key de OpenCode Zen")).toHaveValue("")
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("opencode/zen-free")
  expect(accounts.has("opencode-go")).toBe(false)
  expect(mutations).toEqual(["PUT opencode"])
  await page.getByRole("switch", { name: "Solo modelos gratuitos de Zen" }).click()
  await page.getByLabel("Elegí el modelo que querés usar").selectOption("opencode/zen-paid")
  await page.getByLabel("API key de OpenCode Go").fill("test-go-key")
  await page.getByRole("button", { name: "Conectar OpenCode", exact: true }).click()
  await expect(page.getByLabel("API key de OpenCode Go")).toHaveValue("")
  expect(mutations).toEqual(["PUT opencode", "PUT opencode-go"])
  await expect(page.getByLabel("Elegí el modelo que querés usar")).toHaveValue("opencode/zen-paid")
})
