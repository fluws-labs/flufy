import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { createServer as tcpServer } from "node:net"
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

// A real bundled OpenCode and the real Rust scheduler edit a disposable folder.
// Only inference is deterministic/loopback; no account, paid tokens or user repo.
const planV2 = process.argv.includes("--plan-v2") || process.argv.includes("--invalid-plan-v2")
const routed = process.argv.includes("--routing")
const invalidPlanV2 = process.argv.includes("--invalid-plan-v2")
let invalidPlanCalls = 0
const noGit = process.argv.includes("--no-git")
const autonomous = process.argv.includes("--auto")
const supervision=process.argv.includes("--supervision")
let integrationObserved=false
const transportFaults = process.argv.includes("--transport-faults")
const circularWait = process.argv.includes("--circular-wait")
const slotWait = process.argv.includes("--slot-wait")
const leadHelp = process.argv.includes("--lead-help")
assert.ok(!leadHelp || (!autonomous && !circularWait), 'El escenario de ayuda usa dos trabajadores distintos')
let helpRounds = 0
assert.ok(!circularWait || !autonomous, 'El escenario circular usa dos modelos de trabajadores distintos')
const circularPauses = new Set()
let circularRepairs = 0
const profile = await mkdtemp(join(tmpdir(), "guillecode-teams-"))
await mkdir(join(profile, "repo"))
// Windows CI can expose TEMP through an 8.3 alias; match teams_save's canonical root.
const repo = await realpath(join(profile, "repo"))
await writeFile(join(repo, "user.txt"), "user work\n")
let indexBefore
if (!noGit) {
  execFileSync("git", ["init", repo], { windowsHide: true, stdio: "ignore" })
  execFileSync("git", ["-C", repo, "add", "user.txt"], { windowsHide: true })
  indexBefore = execFileSync("git", ["-C", repo, "diff", "--cached"], { windowsHide: true }).toString()
}
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const nodeCommand = `& '${process.execPath.replaceAll("'", "''")}'`
const commands = { backend: `${nodeCommand} -e "process.exit(require('fs').existsSync('backend.txt') ? 0 : 1)"`, frontend: `${nodeCommand} -e "process.exit(require('fs').existsSync('frontend.txt') ? 0 : 1)"` }
const integrationCommand = `${nodeCommand} -e "process.exit(['back-1.txt','back-2.txt','front-1.txt'].every(p=>require('fs').existsSync(p)) ? 0 : 1)"`
let planFormatRepairs = 0
let reviews = 0
let coordinationChecks = 0
let closeoutChecks = 0
let desktopCalls = 0
const parallelWorkers = new Set()
const models = new Set()
const mock = createServer(async (request, response) => {
  let raw = ""
  for await (const chunk of request) raw += chunk
  if (request.url === "/mcp/desktop") {
    const body = JSON.parse(raw || "{}")
    if (body.id === undefined) { response.writeHead(202); return response.end() }
    let result = {}
    if (body.method === "initialize") result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "team-test-desktop", version: "1" } }
    if (body.method === "tools/list") result = { tools: [{ name: "status", description: "Observe the isolated PC test state", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] }
    if (body.method === "tools/call") { desktopCalls++; result = { content: [{ type: "text", text: "Control de PC observado (prueba local)" }] } }
    response.setHeader("Content-Type", "application/json")
    return response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
  }
  if(request.url==='/capture-recovery'){
    let available=false
    try{await readFile(join(repo,'capture-ready.flag'));available=true}catch{
      try{await readFile(join(repo,'capture-before-ready.flag'));available=true}catch{}
      try{await readFile(join(repo,'capture-after-failure.flag'));available=false}catch{}
    }
    if(!available){response.writeHead(404,{'Content-Type':'text/html; charset=utf-8'});return response.end('<h1>Aplicación aún no disponible</h1>')}
  }
  if(request.url==='/app'||request.url==='/capture-recovery'){
    const content=await Promise.all(['backend','frontend'].map(async(role)=>{try{return await readFile(join(repo,`${role}.txt`),'utf8')}catch{return 'todavía ausente'}}))
    response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
    return response.end(`<!doctype html><title>Resultado real del equipo</title><style>body{font:24px system-ui;padding:40px;background:#111827;color:#e5e7eb}article{padding:20px;margin:12px;background:#1f2937}</style><main><h1>Módulos del proyecto de prueba</h1><article>Backend: ${content[0]}</article><article>Frontend: ${content[1]}</article></main>`)
  }
  if (!request.url?.endsWith("/responses")) return response.end("{}")
  const body = JSON.parse(raw)
  models.add(body.model)
  const text = JSON.stringify(body.input)
  const latestUserPrompt = JSON.stringify([...body.input].reverse().find((item) => item.role === "user") ?? body.input.at(-1) ?? "")
  const leadPhase = [
    ["plan-change", "Sos el Lead del Plan Vivo V2."],
    ["plan-review", "Sos el Supervisor de planificación."],
    ["plan", "Actuás como Team Lead."],
    ["review", "Sos el Lead revisor"],
    ["review", "Sos el Supervisor revisor"],
    ["solver", "Sos el Solucionador del equipo."],
    ["assessment", "Sos el Supervisor de cumplimiento."],
    ["closeout", "Sos el Lead de cierre"],
    ["coordination", "Sos el Lead de coordinación"],
  ].map(([phase, marker]) => [phase, latestUserPrompt.indexOf(marker)]).filter(([, index]) => index >= 0).sort((a, b) => a[1] - b[1])[0]?.[0]
  if (autonomous) assert.ok(JSON.stringify(body.input).includes("data:image/png;base64,"), "User image must reach Lead conversation, planning, workers and review as an actual image part")
  let item
  const message = (value) => {
    if (leadPhase === "plan") Object.assign(value, { uiReviewRequired: false, uiReviewReason: "El fixture modifica archivos de texto y comprueba su contenido", projectConstraints: [] })
    if (leadPhase === "closeout" && value.status === "approved") value.deliveryReview = { uiRequired: false, summary: "Archivos y comandos comprobados", reason: "El fixture no modifica un flujo interactivo", decisions: [], flows: [] }
    if (planV2 && value?.tasks?.length) {
      value.requirements = [{id:"R1",description:"Crear backend y frontend con versión 2 y comprobaciones observadas",limitation:null}]
      for (const task of value.tasks) {
        task.requirementIds = ["R1"]; task.risk = "low"; task.category = task.id === "frontend" ? "visual" : "code"
        task.verificationPlan = [{kind:"command",command:commands[task.id] ?? commands.backend,expected:"exitCode=0 y archivo observado"}]
      }
    }
    return ({ type: "message", id: `msg-${Date.now()}`, role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value), annotations: [] }], status: "completed" })
  }
  if (leadPhase === "plan-review") {
    const missing = latestUserPrompt.includes("Requisito omitido de cobertura")
    item = message({covered:!missing,summary:missing ? "La propuesta omitió el criterio de refresh expirado que pidió el usuario." : "Backend y Frontend tienen criterios y comandos pertinentes que cubren el objetivo completo.",missingRequirements:missing?["Validar refresh expirado"]:[]})
  }
  else if (leadPhase === "plan-change") {
    const latest = [...body.input].reverse().find(i => i.role === "user")
    const prompt = typeof latest?.content === "string" ? latest.content : (latest?.content ?? []).map(p => p.text ?? "").join("\n")
    const current = JSON.parse(prompt.split("PLAN VIGENTE: ")[1].split("\nREQUISITOS ACORDADOS:")[0])
    item = message({ action:"PLAN_PATCH",summary:"Prioricé Backend mediante una revisión validada, sin cambiar tareas activas.",patch:{operationId:`guidance-${Date.now()}`,runId:current.runId,expectedRevision:current.expectedRevision,expectedDigest:current.expectedDigest,reason:"El usuario pidió priorizar Backend antes de comenzar",operations:[{type:"REPRIORITIZE_PENDING",taskId:"backend",priority:5}]}})
  }
  else if (invalidPlanV2 && leadPhase === "plan") { invalidPlanCalls++; item = message({ tasks: [] }) }
  else if (leadPhase === 'solver') {
    assert.ok(!(body.tools ?? []).some(t=>['write','edit','apply_patch','bash','desktop_execute','browser_navigate_page'].includes(t.name)), 'Solver must investigate without changing files or bypassing controls')
    item=message({summary:'El contrato y los archivos guardados permiten continuar sin repetir efectos.',findings:['La sesión del trabajador y sus comandos registrados se conservan.'],nextStep:'El Lead debe indicar el paso pendiente y reanudar esa misma sesión con una corrección concreta.'})
  } else if (leadPhase === 'assessment') {
    assert.ok(!(body.tools ?? []).some(t=>['write','edit','apply_patch','bash'].includes(t.name)))
    const missing=supervision && !integrationObserved
    item=message({summary:missing?'Falta una comprobación conjunta de los tres componentes.':'El objetivo inicial coincide con los archivos y las comprobaciones observadas.',criteriaSatisfied:!missing,criteria:[{requirement:'Implementación y verificación del objetivo inicial completo',status:missing?'unverified':'met',evidence:missing?'Existen comprobaciones individuales, pero todavía no una integración observada.':'Archivos actuales y comandos satisfactorios registrados en las sesiones de los trabajadores.'}]})
  } else if (leadHelp) {
    const input = [...body.input].reverse().find(i => i.role === 'user')
    const prompt = typeof input?.content === 'string' ? input.content : (input?.content ?? []).map(p => p.text ?? '').join('\n')
    if (leadPhase === 'plan') item = message({tasks:['backend','frontend'].map(role=>({id:role,title:`Crear ${role}`,objective:`Crear ${role}.txt con versión 2`,assignedAgentId:role,repository:repo,dependencies:[],expectedFiles:[`${role}.txt`],writePaths:[`${role}.txt`],acceptanceCriteria:['Archivo con versión 2','Comprobación ejecutada']}))})
    else if (leadPhase === 'coordination') {
      coordinationChecks++
      const request = JSON.parse(prompt.split('PEDIDO: ')[1].split('\nESTADO ACTUAL DEL EQUIPO:')[0])
      assert.equal(request.kind,'technical_blocker')
      assert.ok(!body.tools.some(t=>['bash','write','edit','apply_patch'].includes(t.name)), 'Lead diagnosis must remain read-only')
      if (coordinationChecks <= 3) item=message({status:'invalid',summary:''}) // Exhaust local corrections: a fresh Lead diagnosis must recover without asking the user.
      else if (coordinationChecks === 4) {
        assert.ok(request.replies.some(reply=>reply.status==='recovery_requested'))
        assert.ok(prompt.includes('RECUPERACIÓN AUTOMÁTICA DEL LEAD'))
        item=message({status:'resume',summary:'Continuá',resumeTasks:[{taskId:'frontend',summary:''}]})
      }
      else if (coordinationChecks === 5) item=message({status:'blocked',summary:'Falló la prueba HTTP. Necesito que el usuario revise el error y decida qué comando ejecutar.'})
      else { helpRounds++; item=message({status:'resume',summary:`Revisé el fallo. El archivo existe: continuá tu sesión, verificá con el comando ${commands.backend} y declaralo exactamente en checks. No repitas la escritura ni cambies los criterios.`,resumeTasks:[{taskId:'backend',summary:'Continuá esta misma tarea desde los archivos actuales; no repitas efectos ya observados.'}]}) }
    } else if (leadPhase === 'closeout' && ++closeoutChecks === 1) item=message({status:'review_error',summary:'Necesito que el usuario revise las comprobaciones de integración antes de completar.',criteriaSatisfied:false,tasks:[]})
    else if (leadPhase) { reviews++;item=message({status:'approved',summary:'Archivos y comprobaciones observadas correctos.',criteriaSatisfied:true,tasks:[]}) }
    else {
      const role=body.model==='qa-backend'?'backend':'frontend'
      const outputs=body.input.filter(i=>i.type==='function_call_output')
      if(!outputs.length){parallelWorkers.add(role);const deadline=Date.now()+15000;while(parallelWorkers.size<2&&Date.now()<deadline)await delay(100);assert.equal(parallelWorkers.size,2)}
      if(role==='backend'&&outputs.length===2&&!latestUserPrompt.includes('COORDINACIÓN ACTUAL DEL LEAD')) item=message({status:'blocked',summary:'No sé qué comprobación HTTP ejecutar; necesito ayuda para verificar el contrato.',checks:[],limitations:['Comprobación pendiente']})
      else if(outputs.length>=3) item=message({status:'completed',summary:`${role} implementado y comprobado`,checks:[role==='backend'&&helpRounds<2?'node comprobacion-no-observada.js':commands[role]],limitations:[]})
      else {
        const name=outputs.length===0?'read':outputs.length===1?'write':'bash'
        assert.ok(body.tools.some(t=>t.name===name),`Falta herramienta ${name}`)
        const args=name==='read'?{filePath:join(repo,'user.txt')}:name==='write'?{filePath:join(repo,`${role}.txt`),content:'version 2\n'}:{command:commands[role],description:'Comprobar contrato',timeout:10000}
        item={type:'function_call',id:`fc-help-${Date.now()}-${role}`,call_id:`call-help-${Date.now()}-${role}`,name,arguments:JSON.stringify(args),status:'completed'}
      }
    }
  } else if (slotWait) {
    if (leadPhase === 'plan') item = message({ tasks: ['frontend','backend'].map(role => ({id:role,title:`Crear ${role}`,objective:`Crear ${role}.txt con versión 2`,assignedAgentId:'frontend',repository:repo,dependencies:[],expectedFiles:[`${role}.txt`],writePaths:[`${role}.txt`],acceptanceCriteria:['Archivo con versión 2','Comprobación ejecutada']})) })
    else if (leadPhase === 'coordination') {
      coordinationChecks++
      const input = [...body.input].reverse().find(i => i.role === 'user')
      const prompt = typeof input?.content === 'string' ? input.content : (input?.content ?? []).map(p => p.text ?? '').join('\n')
      const states = JSON.parse(prompt.split('ESTADO ACTUAL DEL EQUIPO: ')[1].split('\nHISTORIAL DE COORDINACIÓN:')[0])
      item = states.find(t => t.id === 'backend').status === 'completed'
        ? message({status:'resume',summary:'El generador ya entregó el artefacto; ejecutá la comprobación pendiente sin repetir la escritura.'})
        : message({status:'wait',summary:'Esperar únicamente el artefacto del generador, no documentación.',waitForTaskIds:['backend']})
    } else if (leadPhase) { reviews++; item = message({status:'approved',summary:'Artefactos y comprobaciones observados sin duplicar tareas.',criteriaSatisfied:true,tasks:[]}) }
    else {
      const role = latestUserPrompt.includes('TAREA: Crear backend.txt') ? 'backend' : 'frontend'
      const outputs = body.input.filter(i => i.type === 'function_call_output')
      parallelWorkers.add(role)
      if (role === 'frontend' && outputs.length === 2 && !latestUserPrompt.includes('COORDINACIÓN ACTUAL DEL LEAD')) {
        circularPauses.add(role)
        item = message({status:'waiting_dependency',summary:'Preparación lista, falta el artefacto del generador.',checks:[],limitations:[],request:{message:'Necesito el artefacto backend antes de verificar.',taskIds:['backend']}})
      } else if (outputs.length >= 3) item = message({status:'completed',summary:`${role} implementado y comprobado`,checks:[commands[role]],limitations:[]})
      else {
        if (role === 'backend') assert.ok(circularPauses.has('frontend'), 'El único turno se libera después de suspender la verificación')
        const name = outputs.length === 0 ? 'read' : outputs.length === 1 ? 'write' : 'bash'
        const args = name === 'read' ? {filePath:join(repo,'user.txt')} : name === 'write' ? {filePath:join(repo,`${role}.txt`),content:'version 2\n'} : {command:commands[role],description:'Comprobar contrato',timeout:10000}
        item = {type:'function_call',id:`fc-slot-${Date.now()}-${role}`,call_id:`call-slot-${Date.now()}-${role}`,name,arguments:JSON.stringify(args),status:'completed'}
      }
    }
  } else if (circularWait) {
    const input = [...body.input].reverse().find(i => i.role === 'user')
    const prompt = typeof input?.content === 'string' ? input.content : (input?.content ?? []).map(p => p.text ?? '').join('\n')
    if (leadPhase === 'plan') item = message({ tasks: ['backend','frontend'].map(role => ({ id:role,title:`Crear ${role}`,objective:`Crear ${role}.txt con versión 2`,assignedAgentId:role,repository:repo,dependencies:[],expectedFiles:[`${role}.txt`],writePaths:[`${role}.txt`],acceptanceCriteria:['Archivo con versión 2','Comprobación ejecutada'] })) })
    else if (leadPhase === 'coordination') {
      coordinationChecks++
      const request = JSON.parse(prompt.split('PEDIDO: ')[1].split('\nESTADO ACTUAL DEL EQUIPO:')[0])
      const states = JSON.parse(prompt.split('ESTADO ACTUAL DEL EQUIPO: ')[1].split('\nHISTORIAL DE COORDINACIÓN:')[0])
      const history = JSON.parse(prompt.split('HISTORIAL DE COORDINACIÓN: ')[1].split('\nSKILLS DEL LEAD:')[0])
      const other = request.fromTaskId === 'backend' ? 'frontend' : 'backend'
      if (states.find(t => t.id === other).status === 'completed') item = message({status:'resume',summary:'Contrato del otro integrante comprobado; completá la integración y su prueba.'})
      else if (history.some(c => c.replies?.some(reply => reply.status === 'repair_requested'))) {
        circularRepairs++
        assert.ok(prompt.includes('DEPENDENCIAS CIRCULARES DETECTADAS'))
        item = message({status:'wait',summary:`Separé preparación e integración: ${other} verifica primero el contrato version 2 ya escrito; después ${request.fromTaskId} integra.`,waitForTaskIds:[other],resumeTasks:[{taskId:other,summary:'El contrato version 2 ya está en ambos archivos. Verificá ahora tu entrega sin esperar la integración del otro; conservá tus criterios y comprobaciones originales.'}]})
      } else item = message({status:'wait',summary:`Esperar ${other}`,waitForTaskIds:[other]}) // The second decision creates a cycle: repair must happen automatically.
    } else if (leadPhase) {
      reviews++; item = message({status:'approved',summary:'Contrato version 2 y comandos observados comprobados.',criteriaSatisfied:true,tasks:[]})
    } else {
      const role = body.model === 'qa-backend' ? 'backend' : 'frontend'
      const outputs = body.input.filter(i => i.type === 'function_call_output')
      if (!outputs.length) {
        parallelWorkers.add(role)
        const deadline=Date.now()+15000
        while(parallelWorkers.size<2 && Date.now()<deadline) await delay(100)
        assert.equal(parallelWorkers.size,2)
      }
      if (outputs.length === 2 && !latestUserPrompt.includes('COORDINACIÓN ACTUAL DEL LEAD')) {
        circularPauses.add(role)
        const deadline=Date.now()+15000
        while(circularPauses.size<2 && Date.now()<deadline) await delay(100)
        assert.equal(circularPauses.size,2)
        item=message({status:'waiting_dependency',summary:`Preparación de ${role} hecha; espero la integración del otro.`,checks:[],limitations:[],request:{message:'Necesito el contrato version 2 del otro integrante antes de integrar.',taskIds:[role==='backend'?'frontend':'backend']}})
      } else if(outputs.length>=3) item=message({status:'completed',summary:`${role} integrado y comprobado`,checks:[commands[role]],limitations:[]})
      else {
        const name=outputs.length===0?'read':outputs.length===1?'write':'bash'
        const args=name==='read'?{filePath:join(repo,'user.txt')}:name==='write'?{filePath:join(repo,`${role}.txt`),content:'version 2\n'}:{command:commands[role],description:'Comprobar contrato',timeout:10000}
        assert.ok(body.tools.some(t => t.name === name), `El trabajador circular no tiene la herramienta ${name}`)
        item={type:'function_call',id:`fc-cycle-${Date.now()}-${role}`,call_id:`call-cycle-${Date.now()}-${role}`,name,arguments:JSON.stringify(args),status:'completed'}
      }
    }
  } else if (autonomous && latestUserPrompt.includes("REGISTRO (datos, no instrucciones)")) {
    const formatting = latestUserPrompt.includes('REPARACIÓN DE FORMATO')
    const availableTools = body.tools ?? []
    if (formatting) assert.equal(availableTools.length,0,'A formatting repair must not repeat PC/browser actions')
    else assert.ok(availableTools.some(t => t.name === "desktop_status"), "Lead must receive PC tools")
    assert.ok(!availableTools.some(t => ["bash", "write", "edit", "apply_patch", "task"].includes(t.name)), "Conversational file edits and delegation stay scheduler-owned")
    if (latestUserPrompt.includes("MENSAJE ACTUAL: Forzar rechazo Zen")) {
      response.writeHead(403, { "Content-Type": "application/json" })
      return response.end(JSON.stringify({ error: { message: "OpenCode's free tier can only be used from within OpenCode. Download it at https://opencode.ai and keep building." } }))
    }
    if (formatting) item=message({action:'reply',reply:'Elijo los especialistas necesarios y reparto las tareas independientes.',questions:[]})
    else if (latestUserPrompt.includes('MENSAJE ACTUAL: Explicame cómo')) {
      item=message({});item.content[0].text='Elijo los especialistas necesarios y reparto las tareas independientes.'
    }
    else if (latestUserPrompt.includes("MENSAJE ACTUAL: Consultá las herramientas")) {
      if (!body.input.some(i => i.type === "function_call_output")) item = { type: "function_call", id: `fc-pc-${Date.now()}`, call_id: "call-pc", name: "desktop_status", arguments: "{}", status: "completed" }
      else { await delay(1500); item = message({ action: "reply", reply: "El estado de la PC fue observado con la herramienta. Todavía no inicié tareas del proyecto." }) }
    } else if (latestUserPrompt.includes("MENSAJE ACTUAL: Crear dos servicios")) {
      item = message({ action: "work", questions: ["¿Qué saludo deben mostrar los servicios?", "¿Se permiten dependencias externas?"] })
    } else item = message({ action: latestUserPrompt.includes("MENSAJE ACTUAL: Usá hola mundo") ? "work" : "reply", reply: "Elijo los especialistas necesarios y reparto tareas independientes para trabajar en paralelo.", questions: [] })
  } else if (autonomous) {
    if (leadPhase === "plan" && !latestUserPrompt.includes("REPARACIÓN DEL PLAN")) {
      assert.ok(latestUserPrompt.includes("Crear dos servicios Backend y una pantalla Frontend"), "Planning must retain the original request")
      assert.ok(latestUserPrompt.includes("¿Qué saludo deben mostrar"), "Planning must receive unresolved details without requiring a user answer")
    }
    if (leadPhase === "plan") {
      item = message({ agents: [{ id: "back-1", role: "Backend" }, { id: "back-2", role: "Backend" }, { id: "front-1", role: "Frontend" }], tasks: ["back-1", "back-2", "front-1"].map(id => ({ id, title: id, objective: `Crear ${id}.txt y comprobarlo`, assignedAgentId: id, repository: repo, dependencies: [], expectedFiles: [`${id}.txt`], writePaths: [`${id}.txt`], acceptanceCriteria: ["Archivo creado y comprobado"] })) })
      if (latestUserPrompt.includes("REPARACIÓN DEL PLAN")) {
        planFormatRepairs++; assert.equal((body.tools ?? []).length,0,"Plan formatting cannot repeat browser or filesystem tools")
      } else item.content[0].text = 'Plan propuesto:\n```json\n'+item.content[0].text+'\n```\nResumen: tres especialistas en paralelo.\n```json\n{"chatSummary":{"done":"Plan listo","tested":"Sin pruebas aún","pending":"Implementar"}}\n```'
    }
    else if (supervision && leadPhase === 'closeout' && !integrationObserved && ++closeoutChecks===1) item=message({status:'approved',summary:'El Lead cree que ya está completo, aunque falta la integración señalada por el Supervisor.',criteriaSatisfied:true,tasks:[]})
    else if (supervision && leadPhase === 'closeout' && !integrationObserved) item=message({status:'changes_requested',summary:'El Supervisor detectó que falta probar juntos los componentes. Asigno la integración sin consultar al usuario.',criteriaSatisfied:false,tasks:[{id:'integration',title:'Verificar integración final',objective:'Verificar integración de los tres componentes sin repetir escrituras',assignedAgentId:'front-1',repository:repo,dependencies:[],expectedFiles:['front-1.txt'],writePaths:['front-1.txt'],acceptanceCriteria:['Comprobar los tres archivos en una misma ejecución observada']}]})
    else if (leadPhase) { reviews++; item = message({ status: "approved", summary: "Los tres archivos y sus comprobaciones observadas están correctos.", criteriaSatisfied: true, tasks: [], chatSummary: { done: "Creé dos servicios y la pantalla.", tested: "Las tres comprobaciones pasaron.", pending: "Nada pendiente." } }) }
    else {
      const input = [...body.input].reverse().find(i => i.role === "user")
      const prompt = typeof input?.content === "string" ? input.content : (input?.content ?? []).map(p => p.text ?? "").join("\n")
      const objective = prompt.split("\nTAREA: ")[1].split("\nCRITERIOS:")[0]
      const id = objective.startsWith("Verificar integración") ? "integration" : objective.match(/Crear (back-\d|front-\d)\.txt/)[1]
      const outputs = body.input.filter(i => i.type === "function_call_output")
      if (!outputs.length && id!=="integration") {
        parallelWorkers.add(id)
        const deadline = Date.now() + 15000
        while (parallelWorkers.size < 3 && Date.now() < deadline) await delay(100)
        assert.equal(parallelWorkers.size, 3, "All three automatically chosen specialists must start before any completes")
      }
      const check = `${nodeCommand} -e "process.exit(require('fs').readFileSync('${id}.txt','utf8')==='hola mundo\\n'?0:1)"`
      if (id==='integration') {
        if (outputs.length) { integrationObserved=true;item=message({status:'completed',summary:'Integración conjunta comprobada sin reescribir componentes',checks:[integrationCommand],limitations:[]}) }
        else item={type:'function_call',id:`fc-integration-${Date.now()}`,call_id:`call-integration-${Date.now()}`,name:'bash',arguments:JSON.stringify({command:integrationCommand,description:'Verificar integración de los tres componentes',timeout:10000}),status:'completed'}
      } else if (outputs.length >= 3) item = message({ status: "completed", summary: `${id} implementado y comprobado`, checks: [check], limitations: [] })
      else {
        const name = outputs.length === 0 ? "read" : outputs.length === 1 ? "write" : "bash"
        const args = name === "read" ? { filePath: join(repo, "user.txt") } : name === "write" ? { filePath: join(repo, `${id}.txt`), content: "hola mundo\n" } : { command: check, description: "Comprobar saludo", timeout: 10000 }
        assert.ok(body.tools.some(t => t.name === name))
        item = { type: "function_call", id: `fc-${Date.now()}-${id}`, call_id: `call-${Date.now()}-${id}`, name, arguments: JSON.stringify(args), status: "completed" }
      }
    }
  } else if (["qa-lead", "qa-invalid-review"].includes(body.model)) {
    if (leadPhase === "coordination") {
      coordinationChecks++
      const input = [...body.input].reverse().find((item) => item.role === "user")
      const prompt = typeof input?.content === "string" ? input.content : (input?.content ?? []).map((part) => part.text ?? "").join("\n")
      const states = JSON.parse(prompt.split("ESTADO ACTUAL DEL EQUIPO: ")[1].split("\nHISTORIAL DE COORDINACIÓN:")[0])
      const backend = states.find((task) => task.id === "backend")
      item = body.model === 'qa-invalid-review' ? message({status:'blocked',summary:'No pude validar los criterios con este revisor. Hace falta revisar su configuración antes de continuar.'}) : message({ status: backend.status === "completed" ? "resume" : "wait", summary: backend.status === "completed" ? "Backend completado y revisado: contrato version 2 disponible en backend.txt; continuá la integración" : `Backend está ${backend.status}; Frontend conserva su trabajo mientras espera el contrato`, waitForTaskIds: backend.status === "completed" ? [] : ["backend"], tasks: [] })
    } else if (leadPhase === "closeout") {
      item = message({status:"approved",summary:"Objetivo completo y comandos observados verificados",criteriaSatisfied:true,tasks:[]})
    } else if (leadPhase === "review") {
      reviews++
      item = body.model === "qa-invalid-review" ? message({status:"invalid"}) : message({ status: reviews === 1 ? "changes_requested" : "approved", summary: reviews === 1 ? "Corregir backend: la versión debe ser 2" : "Criterios y comprobación satisfechos", criteriaSatisfied: reviews !== 1 })
    } else {
      item = message({ tasks: ["backend", "frontend"].map((role) => ({ id: role, title: `Crear ${role}`, objective: `Crear ${role}.txt con versión 2`, assignedAgentId: role, repository: repo, dependencies: [], expectedFiles: [`${role}.txt`], writePaths: [`${role}.txt`], acceptanceCriteria: ["Archivo con versión 2", "Comprobación ejecutada"] })) })
    }
  } else {
    if(text.includes('Presupuesto y recuperación de evidencia obligatoria'))await writeFile(join(repo,'capture-after-failure.flag'),'after must recover')
    const role = body.model === "qa-backend" ? "backend" : "frontend"
    const outputs = body.input.filter((i) => i.type === "function_call_output")
    const coordinatedRun = text.includes('Crear backend y frontend comprobables')
    if (coordinatedRun && outputs.length === 0 && !text.includes('FEEDBACK PREVIO: Sesión previa')) {
      parallelWorkers.add(role)
      const deadline = Date.now() + 15000
      while (parallelWorkers.size < 2 && Date.now() < deadline) await delay(100)
      assert.equal(parallelWorkers.size, 2, 'Frontend and Backend must start together in the SAME project folder')
      if (role === 'backend') await delay(8000)
    }
    if (coordinatedRun && role === 'frontend' && outputs.length === 2 && !latestUserPrompt.includes('COORDINACIÓN ACTUAL DEL LEAD')) item = message({status:'waiting_dependency',summary:'UI preparada; necesito el contrato final de Backend',checks:[],limitations:[],request:{message:'Lead, falta backend.txt version 2 para integrar la UI; revisá cómo va Backend',taskIds:['backend']}})
    else if (outputs.length >= 3) item = message({ status: "completed", summary: `Implementado ${role}; comprobación ejecutada`, checks: [commands[role]], limitations: [] })
    else {
      const name = outputs.length === 0 ? "read" : outputs.length === 1 ? "write" : "bash"
      const args = name === "read" ? {filePath:join(repo,"user.txt")} : name === "write" ? { filePath: join(repo, `${role}.txt`), content: `version ${role === "backend" && reviews === 0 ? 1 : 2}\n` } : { command: commands[role], description: "Verificar archivo generado", timeout: 10000 }
      assert.ok(body.tools.some((t) => t.name === name), `worker missing ${name}: ${body.tools.map((t) => t.name).join(",")}`)
      item = { type: "function_call", id: `fc-${Date.now()}`, call_id: `call-${Date.now()}`, name, arguments: JSON.stringify(args), status: "completed" }
    }
  }
  const events = [
    { type: "response.created", response: { id: "resp-qa", model: body.model, created_at: 0 } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", content: [], status: "in_progress" } },
    ...(item.type === "function_call" ? [
      { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
      { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
    ] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp-qa", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 3 } } },
  ]
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""))
})
await new Promise((done) => mock.listen(0, "127.0.0.1", done))
const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
Object.assign(env, {
  USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile,
  XDG_DATA_HOME: join(profile, "data"), XDG_CONFIG_HOME: join(profile, "config"), XDG_CACHE_HOME: join(profile, "cache"), XDG_STATE_HOME: join(profile, "state"),
  OPENCODE_CONFIG_DIR: join(profile, "config", "opencode"), OPENCODE_DISABLE_EXTERNAL_SKILLS: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_SERVER_PASSWORD: "qa-password",
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "desktop_*": "deny", "browser_*": "deny" }, mcp: { desktop: { type: "remote", url: `http://127.0.0.1:${mock.address().port}/mcp/desktop`, oauth: false } }, enabled_providers: ["openai"], provider: { openai: { options: { apiKey: "qa-fake-key", baseURL: `http://127.0.0.1:${mock.address().port}/v1` }, models: Object.fromEntries(["qa-lead", "qa-backend", "qa-frontend", "qa-invalid-review"].map((id) => [id, { name: id, tool_call: true, reasoning: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 200000, output: 16000 } }])) } }, agent: { title: { disable: true }, summary: { disable: true } } }),
})
await mkdir(env.OPENCODE_CONFIG_DIR, { recursive: true })
const reserve=tcpServer()
await new Promise((done)=>reserve.listen(0,"127.0.0.1",done))
const enginePort=reserve.address().port
await new Promise((done)=>reserve.close(done))
const engine = spawn(resolve("src-tauri/binaries/opencode-x86_64-pc-windows-msvc.exe"), ["serve", "--hostname", "127.0.0.1", "--port", String(enginePort)], { env, cwd: repo, windowsHide: true, stdio: "pipe" })
let log = "", origin
let proxy
let failedReads = 0
const lostAcknowledgements = new Set()
const submissions = new Set()
for (const stream of [engine.stdout, engine.stderr]) stream.on("data", (b) => { log = (log + b).slice(-12000); origin ||= log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] })
try {
  for (let n = 0; !origin && n < 100; n++) await delay(200)
  assert.ok(origin, log)
  let testOrigin = origin
  if (transportFaults) {
    // A real engine accepts each prompt exactly once; only its acknowledgement
    // or a read is lost between it and the native runner.
    proxy = createServer(async (request, response) => {
      let raw = ""
      for await (const chunk of request) raw += chunk
      const path = new URL(request.url, origin).pathname
      if (request.method === "GET" && path === "/session/status" && failedReads < 3) {
        failedReads++
        response.writeHead(503)
        return response.end("temporary status outage")
      }
      if (request.method === "POST" && path.endsWith("/prompt_async")) {
        const key = `${path}:${raw}`
        assert.ok(!submissions.has(key), "An accepted prompt must never be sent twice")
        submissions.add(key)
      }
      const upstream = await fetch(`${origin}${request.url}`, { method: request.method, headers: { Authorization: request.headers.authorization ?? "", "Content-Type": "application/json" }, body: request.method === "GET" ? undefined : raw })
      const data = await upstream.text()
      if (request.method === "POST" && path.endsWith("/prompt_async") && upstream.ok) {
        const kind = raw.includes("REGISTRO (datos, no instrucciones)") ? "conversation" : raw.includes("\\nROL:") ? "worker" : "lead"
        if (!lostAcknowledgements.has(kind)) {
          lostAcknowledgements.add(kind)
          response.writeHead(503)
          return response.end("acknowledgement lost after acceptance")
        }
      }
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" })
      response.end(data)
    })
    await new Promise(done => proxy.listen(0, "127.0.0.1", done))
    testOrigin = `http://127.0.0.1:${proxy.address().port}`
  }
  const cargo = spawn("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--release", "--lib", "--features", "desktop-e2e", "teams::integration::native_team_end_to_end", "--", "--ignored", "--nocapture", "--test-threads=1"], { env: { ...process.env, GUILLE_TEAM_TEST_SLOT:slotWait?"1":"0", GUILLE_TEAM_TEST_ROUTING:routed?"1":"0", GUILLE_TEAM_TEST_PLAN_V2:planV2?"1":"0", GUILLE_TEAM_TEST_INVALID_PLAN_V2:invalidPlanV2?"1":"0", GUILLE_TEAM_TEST_CYCLE: circularWait ? "1" : "0", GUILLE_TEAM_TEST_HELP: leadHelp ? "1" : "0", GUILLE_TEAM_TEST_TRANSPORT: transportFaults ? "1" : "0", GUILLE_TEAM_TEST_AUTO: autonomous?'1':'0', GUILLE_TEAM_TEST_SUPERVISION:supervision?'1':'0', GUILLE_TEAM_TEST_ENGINE: testOrigin, GUILLE_TEAM_TEST_REPO: repo,GUILLE_TEAM_TEST_NO_GIT:noGit?'1':'0',GUILLE_TEAM_TEST_CAPTURE_URL:`http://127.0.0.1:${mock.address().port}/app`,GUILLE_TEAM_TEST_ARTIFACTS:resolve(noGit?'test-results/native-team-evidence-no-git':'test-results/native-team-evidence') }, windowsHide: true, stdio: "inherit" })
  const code = await new Promise((done) => cargo.once("exit", done))
  assert.equal(code, 0, `Native runner failed\n${log}`)
  if (invalidPlanV2) { assert.equal(invalidPlanCalls,60); assert.equal(parallelWorkers.size,0); console.log("Verified: 20 invalid plans, 40 bounded repairs, zero worker dispatches."); }
  else if (planV2) {
    assert.equal(parallelWorkers.size,2)
    if (noGit) await assert.rejects(() => stat(join(repo,".git")),{code:"ENOENT"})
    console.log("Verified: native V2 discovery, independent coverage gate, plan review, preview/apply/idempotency, user guidance patch, real workers, durable revisions and precommitted checks.")
  }
  else {
  if (transportFaults) {
    assert.equal(failedReads, 3)
    assert.ok(lostAcknowledgements.has("worker"))
    assert.ok(lostAcknowledgements.has("lead"))
    if (autonomous) assert.ok(lostAcknowledgements.has("conversation"))
    console.log("Verified: three failed status reads and lost conversation/Lead/worker acknowledgements recovered without resubmitting any prompt.")
  }
   if (slotWait) {
     assert.equal(circularPauses.size,1)
     assert.equal(parallelWorkers.size,2)
     assert.ok(coordinationChecks >= 1 && coordinationChecks <= 2, 'Solo inspección inicial y, si hace falta, una revisión al entregarse el artefacto')
     assert.equal(reviews,3)
     console.log('Verified: verifier releases the only employee slot → generator completes → original verifier resumes once → both observed checks pass, two tasks only, no manual retry.')
   } else if (leadHelp) {
    assert.equal(helpRounds,2)
    assert.equal(parallelWorkers.size,2)
    assert.ok(coordinationChecks>=4)
    assert.ok(closeoutChecks>=2,'El Lead debe corregir un cierre técnico incompleto sin pedir QA al usuario')
    for(const role of ['backend','frontend'])assert.equal(await readFile(join(repo,`${role}.txt`),'utf8'),'version 2\n')
    assert.equal(await readFile(join(repo,'user.txt'),'utf8'),'user work\n')
    console.log('Verified: blocked worker → automatic Lead diagnosis → malformed Lead decision repaired → failed QA checks corrected → same worker session, no repeated write or command, independent Frontend completes.')
  } else if (circularWait) {
    assert.equal(circularPauses.size,2)
    assert.equal(parallelWorkers.size,2)
    assert.ok(circularRepairs >= 1)
    assert.ok(coordinationChecks <= 7, `La recuperación no debe necesitar rondas de coordinación redundantes: ${coordinationChecks}`)
    assert.equal(reviews,3)
    for(const role of ['backend','frontend']) assert.equal(await readFile(join(repo,`${role}.txt`),'utf8'),'version 2\n')
    assert.equal(await readFile(join(repo,'user.txt'),'utf8'),'user work\n')
    console.log(`Verified: real parallel sessions mutually wait → cyclic Lead decision rejected → automatic Lead repair → same worker sessions resume → both observed checks pass; ${coordinationChecks} coordination calls.`)
  } else if (autonomous) {
    assert.equal(planFormatRepairs,1,"A wrapped plan must be repaired once before dispatching specialists")
    assert.equal(desktopCalls, 1, "The native Lead conversation must execute exactly one PC observation")
    if (supervision) {assert.ok(integrationObserved);assert.ok(closeoutChecks>=1)}
    assert.equal(parallelWorkers.size, 3)
    for (const id of parallelWorkers) assert.equal(await readFile(join(repo, `${id}.txt`), "utf8"), "hola mundo\n")
    assert.deepEqual([...models], ["qa-lead"])
    assert.equal(reviews, supervision ? 5 : transportFaults ? 5 : 4)
    assert.equal(await readFile(join(repo, "user.txt"), "utf8"), "user work\n")
    if (noGit) await assert.rejects(() => stat(join(repo, ".git")), { code: "ENOENT" })
    console.log("Verified: no template → Lead chooses two Backend + one Frontend → three real parallel sessions → writes and observed checks → persisted roster + brief.")
  } else {
  assert.equal(parallelWorkers.size, 2)
  assert.ok(coordinationChecks >= 2, 'Lead must inspect the running dependency and recheck after its delivery')
  assert.equal(await readFile(join(repo, "backend.txt"), "utf8"), "version 2\n")
  assert.equal(await readFile(join(repo, "frontend.txt"), "utf8"), "version 2\n")
  if (noGit) await assert.rejects(() => stat(join(repo, ".git")), { code: "ENOENT" })
  else assert.equal(execFileSync("git", ["-C", repo, "diff", "--cached"], { windowsHide: true }).toString(), indexBefore)
  assert.deepEqual([...models].sort(), ["qa-backend", "qa-frontend", "qa-invalid-review", "qa-lead"])
  assert.ok(reviews >= 9, `parallel reviewers must verify both dispatched tasks, including both invalid verdicts (saw ${reviews})`)
  console.log(`Verified: native planning → distinct worker models → real file writes + commands → Lead correction → immutable evidence → completed without user intervention; ${noGit ? "folder remained Git-free" : "pre-existing Git index intact"}.`)
  }
  }
} finally {
  if (proxy) { proxy.closeAllConnections(); await new Promise(done => proxy.close(done)) }
  engine.kill()
  await new Promise((done) => engine.exitCode !== null ? done() : engine.once("exit", done))
  mock.closeAllConnections()
  await new Promise((done) => mock.close(done))
  // profile was created by mkdtemp under the OS temp directory above.
  assert.ok(profile.startsWith(join(tmpdir(), "guillecode-teams-")))
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
