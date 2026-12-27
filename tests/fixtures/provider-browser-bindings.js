import connect from "./provider-browser-connect.js";
import selectEmbedding from "./provider-browser-selection.js";
import replace from "./provider-browser-token.js";
import remove from "./provider-browser-clear.js";
import diagnostics from "./provider-browser-diagnostics.js";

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
    await button("Connect", form).click();
    await form.waitFor({ state: "hidden" });
    await page.getByText("http://127.0.0.1:19743/" + name, {exact: false}).waitFor();
    await button("Dismiss notification").click();
  }
  const tab = label => page.getByRole("navigation", {name:"Control plane sections"}).getByRole("link", {name:label,exact:true}).click();
  const form = page.getByRole("dialog");
  const shot = async name => {
    if (await page.locator("body").evaluate(el => el.scrollWidth > window.innerWidth)) throw Error("Horizontal overflow on " + name);
    if (capture) await capture(name);
  };
  if (await page.getByText(/Configured models|Processing defaults|Model connections/).count()) throw Error("Unexpected duplicate controls");
  await shot("providers");
  await button("Edit").first().click();
  if (await form.getByLabel("API token").inputValue()) throw Error("Credential exposed");
  await button("Cancel",form).click();
  await tab("Models");
  for (const [name, selections] of [["botcf",["qwen3.7", "embed-1","no-json"]], ["test",["Qwen3.7","shared-llm"]]]) {
    await button("Add models").click();
    await form.getByLabel("Provider",{exact:true}).selectOption({label:name});
    for (const model of selections) {
      await form.getByLabel("Search catalog").fill(model);
      await form.getByRole("checkbox",{name:model,exact:true}).check();
    }
    await form.getByLabel("Search catalog").clear();
    if (name === "botcf") {
      await button("Refresh catalog",form).click();
      await button("Add selected (3)",form).waitFor();
      await shot("catalog");
    }
    await button("Add selected (" + selections.length + ")",form).click();
    await form.waitFor({state:"hidden"});
    await page.getByText(selections[0],{exact:true}).waitFor();
    await button("Dismiss notification").click();
  }
  await tab("Engine assignments");
  const memory = "Memory consolidation", vision = "Image descriptions (Vision)";
  const save = button("Save changes");
  await combo(memory).click();
  if (await page.getByRole("option",{name:"botcf-shared-llm"}).count()) throw Error("Unselected model appeared in choices");
  await combo(memory).press("Escape");
  await select("Embedding", "embed", "botcf-embed-1");
  await select("Wiki generation", "qwen", "test-Qwen3.7");
  await select(memory, "qwen", "test-Qwen3.7");
  await select(vision, "botcf-", "botcf-qwen3.7");
  await page.getByLabel("Automatically extract").check();
  if (await save.isEnabled()) throw Error("Consent must be required");
  await page.getByLabel("Allow this provider").check();
  await save.click();
  await page.getByText("Engine assignments saved.").waitFor();
  await button("Dismiss notification").click();
  await page.reload();
  if (await combo(memory).inputValue() !== "test-Qwen3.7" || await combo(vision).inputValue() !== "botcf-qwen3.7"
      || await combo("Wiki generation").inputValue() !== "test-Qwen3.7" || !await page.getByLabel("Automatically extract").isChecked())
    throw Error("Saved selections did not survive reload");
  await shot("engines");
  const before = JSON.stringify(engine);
  await select(memory, "no-json", "botcf-no-json");
  await select(vision, "test-", "test-Qwen3.7");
  await page.getByLabel("Automatically extract").uncheck();
  await save.click();
  const memoryError = page.getByRole("alert").filter({hasText:"Memory consolidation"});
  await memoryError.filter({hasText:"requires one JSON object"}).waitFor();
  if (!(await memoryError.innerText()).includes("Relay request ID")) throw Error("Memory failure has no correlation ID");
  await shot("memory-probe");
  await page.reload();
  if (await combo(memory).inputValue() !== "test-Qwen3.7" || await combo(vision).inputValue() !== "botcf-qwen3.7"
      || !await page.getByLabel("Automatically extract").isChecked()) throw Error("A failed Memory probe changed saved assignments");
  await select("Wiki generation", "shared", "test-shared-llm");
  await select(vision, "no-json", "botcf-no-json");
  await save.click();
  await page.getByRole("alert").filter({hasText:vision}).waitFor();
  if (JSON.stringify(engine) !== before) throw Error("A failed test changed the external engine");
  await page.reload();
  if (await combo(vision).inputValue() !== "botcf-qwen3.7") throw Error("A failed test changed the existing Vision selection");
  await tab("Models");
  const shared = page.locator(".model-row").filter({hasText:"Qwen3.7",has:page.getByText("test",{exact:true})});
  await shared.getByText("Wiki generation, Memory consolidation").waitFor();
  if (await shared.count() !== 1) throw Error("One model used twice should have just one row");
  await shot("models");
  await button("Manage",shared).click();
  if (!await button("Remove model",form).isDisabled()) throw Error("Active model can be removed");
  await button("Done",form).click();
  await button("Manage",page.locator(".model-row").filter({hasText:"no-json"})).click();
  await button("Remove model",form).click();
  await button("Remove model",form).click();
  await page.getByText("no-json",{exact:true}).waitFor({state:"hidden"});
  await page.setViewportSize({ width:390, height:844 });
  await shot("models-mobile");
  await tab("Engine assignments");
  await combo(memory).waitFor();
  await shot("engines-mobile");
  await combo(memory).click();
  await combo(memory).fill("qwen");
  await page.getByRole("option",{name:"botcf-qwen3.7"}).waitFor();
  const bounds = await page.getByRole("listbox", {name:memory}).boundingBox();
  if (!bounds || bounds.y + bounds.height > 844) throw new Error("Choices below viewport");
  await shot("mobile");
  await page.getByRole("option", { name:"botcf-qwen3.7" }).click();
  if (!await save.isDisabled()) throw Error("Switching the automatic Memory provider needs fresh consent");
  await page.getByLabel("Allow this provider").check();
  await save.click();
  await page.getByText("Engine assignments saved.").waitFor();
  await page.reload();
  if (await combo(memory).inputValue() !== "botcf-qwen3.7") throw Error("Mobile switch failed");
  engine.phase = "not_installed";
  await page.reload();
  if (await combo(vision).isDisabled() || !await combo("Embedding").isDisabled()) throw Error("Wrong dependency on external engine");
  await select(vision,"Off","Off");
  await save.click();
  await page.getByText("Engine assignments saved.").waitFor();
  await page.reload();
  if (await combo(vision).inputValue() !== "Off") throw Error("Vision was not cleared");
  engine.phase = "ready";
  await page.setViewportSize({width:1280,height:930});
  const controls = {tab, button, form, select};
  await connect(page, controls);
  await selectEmbedding(page, controls, "browser-gateway");
  await replace(page, controls);
  await remove(page, controls);
  await diagnostics(page, controls);
  // Reproduce a healthy discovery endpoint with an unavailable Wiki endpoint.
  await tab("Providers");
  await button("Edit",page.locator(".provider-row").filter({has:page.getByText("test",{exact:true})})).click();
  await form.getByLabel("API token").fill("fixture-test-catalog-only");
  await button("Save changes", form).click();
  await page.getByText("Provider updated.").waitFor();
  await button("Dismiss notification").click();
  await tab("Engine assignments");
  if (await combo("Wiki generation").inputValue() !== "test-Qwen3.7") throw Error("Token change lost Wiki assignment");
  await page.getByText(/Current token untested/).waitFor();
  await tab("Models");
  await button("Manage", shared).click();
  const wikiTest = form.getByText("Wiki generation", {exact:true}).locator("../..");
  await button("Test",wikiTest).click();
  await form.getByRole("alert").filter({hasText:"Wiki generation test failed — provider returned HTTP 502"}).waitFor();
  if ((await form.innerText()).includes("private fixture")) throw Error("Model test leaked gateway details");
  await shot("provider-502");
}
