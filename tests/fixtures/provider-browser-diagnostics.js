import selectEmbedding from "./provider-browser-selection.js";

export default async function diagnostics(page, controls) {
  const {form, tab, button} = controls;
  await tab("Providers");
  await button("Add provider").click();
  await form.getByLabel("Provider name").fill("diagnostics-only");
  await form.getByLabel("Base URL").fill("http://127.0.0.1:19743/models-unavailable");
  await form.getByLabel("API token").fill("e2e-provider-token");
  await button("Connect",form).click();
  const discovery = form.getByRole("alert").filter({hasText:"Model discovery failed (GET /models)"});
  await discovery.waitFor();
  if (!/Relay request ID: [a-f0-9-]{36}/.test(await discovery.innerText())) throw Error("Discovery error lacks correlation ID");
  await form.getByLabel("Base URL").fill("http://127.0.0.1:19743/embedding-unavailable");
  await button("Connect",form).click();
  await page.getByText("diagnostics-only",{exact:true}).waitFor();
  await button("Dismiss notification").click();
  await selectEmbedding(page,controls,"diagnostics-only");
  const embedding = page.getByRole('alert').filter({ hasText: 'Embedding failed (POST /embeddings)' });
  await embedding.waitFor();
  const message = await embedding.innerText();
  if (!message.includes('upstream code: bad_response_status_code') || !message.includes('upstream reported HTTP 404')) throw new Error('Safe upstream JSON summary is missing');
  if (!message.includes('fixture-gateway-request-502') || !/Relay request ID: [a-f0-9-]{36}/.test(message)) throw new Error('Embedding error lacks correlation IDs');
  if (/e2e-provider-token|private gateway detail/.test(message)) throw new Error('Upstream secrets leaked into alert');
  await page.reload();
  if (await page.getByRole("combobox",{name:"Embedding",exact:true}).inputValue() !== "botcf-embed-1")
    throw Error("Failed selection replaced the active assignment");
}
