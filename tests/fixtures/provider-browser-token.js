export default async function replace(page, {button, form, tab}) {
  await page.getByText("Engine assignments saved.").waitFor();
  await button("Dismiss notification").click();
  await tab("Providers");
  const provider = page.locator(".provider-row").filter({hasText:"browser-gateway"});
  await button("Edit",provider).click();
  await form.getByText(/refresh the catalog/).waitFor();
  if (!await form.getByLabel("Base URL").evaluate(input => input.readOnly)) throw Error("Active endpoint can be changed");
  await form.getByLabel("API token").fill("bad-token");
  await button("Save changes",form).click();
  await form.getByRole("alert").filter({hasText:"authorization failed"}).waitFor();
  await form.getByLabel("API token").fill("e2e-replacement-token");
  await form.getByText(/Saving checks the model catalog only/).waitFor();
  await button("Save changes",form).click();
  await page.getByText("Provider updated.").waitFor();
  await page.reload();
  await tab("Models");
  const model = page.locator(".model-row").filter({hasText:"browser-gateway"});
  await model.getByText("Current token untested").waitFor();
  await button("Manage",model).click();
  await form.getByText(/3 dimensions/).waitFor();
  await form.getByText("Untested",{exact:true}).waitFor();
  const probe = page.waitForResponse(r => r.url().endsWith("/test") && r.request().method() === "POST");
  await button("Test",form).click();
  if (!(await (await probe).json()).report.ok) throw Error("Runtime probe failed");
  await button("Done",form).click();
}
