// Run against provider-browser-server.ts with a signed-in, fresh admin page.
// Only the external knowledge engine is stubbed. Provider preparation, model
// tests, authentication and intake persistence use Relay's real HTTP routes.
export default async function providerBindings(page, capture) {
  const engine = { phase: "ready", version: "fixture" };
  await page.route("**/api/knowledge/engine", route => route.fulfill({ json: engine }));
  await page.route("**/api/knowledge/engine/initialize", route => {
    Object.assign(engine, route.request().postDataJSON());
    return route.fulfill({ json: engine });
  });
  await page.goto("http://127.0.0.1:19742/knowledge/integrated/providers");
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const combo = name => page.getByRole("combobox", { name, exact: true });
  const select = async (name, search, label) => {
    await combo(name).click();
    await combo(name).fill(search);
    await page.getByRole("option", { name: label, exact: true }).click();
    if (await combo(name).inputValue() !== label) throw new Error("Model choice was not retained");
  };
  for (const name of ["botcf", "test"]) {
    await button("Add provider").click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Provider name").fill(name);
    await form.getByLabel("Base URL").fill("http://127.0.0.1:19743/" + name);
    await form.getByLabel("API token").fill("fixture-" + name + "-key");
    await button("Connect and fetch models", form).click();
    await form.waitFor({ state: "hidden" });
    await page.getByText("http://127.0.0.1:19743/" + name, {exact: false}).waitFor();
    await button("Dismiss notification").click();
  }
  const memory = "Memory extraction", vision = "Image descriptions (Vision)";
  await combo(memory).fill("qwen3.7");
  if (await page.getByRole("listbox", {name:memory}).getByRole("option").count() !== 2) throw new Error("Missing provider-qualified options");
  if (capture) await capture("memory");
  await page.getByRole("option", { name: "test-Qwen3.7" }).click();
  await button("Test and save default").click();
  await button("Test and save default").waitFor({state:"hidden"});
  await select(vision, "botcf-", "botcf-qwen3.7");
  await button("Test and save default").click();
  await button("Test and save default").waitFor({state:"hidden"});
  await page.reload();
  if (await combo(memory).inputValue() !== "test-Qwen3.7" || await combo(vision).inputValue() !== "botcf-qwen3.7")
    throw new Error("Incorrect default after reload");
  await select(memory, "no-json", "botcf-no-json");
  await button("Test and save default").click();
  await page.getByRole("alert").filter({ hasText: "Memory probe" }).waitFor();
  await page.reload();
  if (await combo(memory).inputValue() !== "test-Qwen3.7") throw new Error("Failed probe changed the default");
  await button("Model connections").click();
  await select("Embedding", "embed", "botcf-embed-1");
  await combo("Wiki generation").fill("shared-llm");
  if (await page.getByRole("listbox", {name:"Wiki generation"}).getByRole("option").count() !== 2) throw new Error("Same-named models were merged");
  if (capture) await capture("wiki");
  await combo("Wiki generation").press("ArrowDown");
  await combo("Wiki generation").press("ArrowDown");
  await combo("Wiki generation").press("Enter");
  await button("Apply model connections").click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  await page.reload();
  await button("Model connections").click();
  if (await combo("Wiki generation").inputValue() !== "test-shared-llm") throw new Error("Wrong gateway in engine assignment");
  await button("Cancel").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await combo(memory).fill("qwen");
  await combo(memory).scrollIntoViewIfNeeded();
  const bounds = await page.getByRole("listbox", {name:memory}).boundingBox();
  if (!bounds || bounds.y + bounds.height > 844) throw new Error("Model choices fell below the mobile viewport");
  if (capture) await capture("mobile");
  await page.getByRole("option", { name: "botcf-qwen3.7" }).click();
  if (await combo(memory).inputValue() !== "botcf-qwen3.7") throw new Error("Mobile model switch failed");
  await page.setViewportSize({ width: 1280, height: 930 });
  await page.reload();
  await button("Configure standalone model").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Provider ID").fill("old-wiki");
  await dialog.getByLabel("Base URL").fill("http://127.0.0.1:19743");
  await dialog.getByLabel("API token").fill("e2e-provider-token");
  await button("Fetch models", dialog).click();
  await combo("Purpose").selectOption("wiki_llm");
  await combo("Model").selectOption("fixture-chat");
  await button("Test and save", dialog).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("old-wiki-fixture-chat", { exact:true }).waitFor();
  await button("Add provider").click();
  await dialog.getByLabel("Provider name").fill("legacy");
  await combo("Connection details").selectOption("old-wiki");
  if (await dialog.getByLabel("API token").count()) throw new Error("Reusing the connection should not need a second key");
  await button("Connect and fetch models", dialog).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("legacy-fixture-chat", { exact:true }).waitFor();
  await select(memory, "legacy-", "legacy-fixture-chat");
}
