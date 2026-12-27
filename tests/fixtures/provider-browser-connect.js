export default async function connect(page, {button, form, tab}) {
  await tab("Providers");
  await button("Add provider").click();
  await form.getByLabel("Provider name").fill("browser-gateway");
  await form.getByLabel("Base URL").fill("http://127.0.0.1:19743");
  await form.getByLabel("API token").fill("bad-token");
  await button("Connect",form).click();
  await form.getByRole("alert").filter({hasText:"authorization failed"}).waitFor();
  if (await page.getByText("browser-gateway", {exact:true}).count()) throw Error("Invalid credentials were saved");
  await form.getByLabel("API token").fill("e2e-provider-token");
  await button("Connect",form).click();
  await page.getByText("http://127.0.0.1:19743/v1",{exact:true}).waitFor();
  await button("Dismiss notification").click();
  const leaked = await page.evaluate(() => [localStorage,sessionStorage].some(store => JSON.stringify(store).includes("e2e-provider-token")));
  if (leaked) throw Error("Provider token leaked to browser storage");
}
