export default async function selectEmbedding(page, {button, form, tab, select}, name) {
  await tab("Models");
  await button("Add models").click();
  await form.getByLabel("Provider",{exact:true}).selectOption({label:name});
  await form.getByLabel("Search catalog").fill("embedding");
  if (await form.getByRole("checkbox").count() !== 1) throw Error("Model filtering failed");
  await form.getByLabel("fixture-embedding").check();
  await form.getByLabel("Provider",{exact:true}).selectOption({label:"botcf"});
  if (!await button("Add selected",form).isDisabled()) throw Error("Changed provider retained stale selections");
  await form.getByLabel("Provider",{exact:true}).selectOption({label:name});
  await form.getByLabel("fixture-embedding").check();
  await button("Add selected (1)",form).click();
  await page.locator(".model-row").filter({hasText:name}).getByText("fixture-embedding").waitFor();
  await button("Dismiss notification").click();
  await tab("Engine assignments");
  await select("Embedding", name, name + "-fixture-embedding");
  await page.getByText(/separate index/).waitFor();
  await button("Save changes").click();
}
