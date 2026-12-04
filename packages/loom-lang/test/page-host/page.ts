import { servedBy } from './HostedServers'
import { address, scenario } from './scenario'

declare const document: { readonly body: { textContent: string } }

const posted = (path: string, body: string): Promise<string> =>
  fetch(path, { method: 'POST', body }).then((answer) => answer.text())

const mermaid = await fetch('/mermaid.loom').then((answer) => answer.text())

const worker = new Worker('/host.js', { type: 'module' })

document.body.textContent = await scenario(servedBy(worker, address), mermaid)
  .then(
    (report) => posted('/report', JSON.stringify(report)),
    (failure: unknown) => posted('/failure', `The scenario failed: ${String(failure)}`),
  )
  .finally(() => worker.terminate())
