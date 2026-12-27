export default async function remove(page, {button, form, tab, select}) {
  await tab("Engine assignments");
  await select("Embedding", "botcf", "botcf-embed-1");
  await button("Save changes").click();
  await page.getByText("Engine assignments saved.").waitFor();
  await button("Dismiss notification").click();
  await tab("Models");
  const model = page.locator(".model-row").filter({hasText:"browser-gateway"});
  await button("Manage",model).click();
  await button("Remove model",form).click();
  await button("Remove model",form).click();
  await model.waitFor({state:"hidden"});
  await tab("Providers");
  await button("Delete browser-gateway").click();
  await button("Delete provider",form).click();
  await page.getByText("browser-gateway",{exact:true}).waitFor({state:"hidden"});
}
