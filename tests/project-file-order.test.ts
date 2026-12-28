import assert from "node:assert/strict";
import test from "node:test";
import { directoryContents, orderEntries } from "../frontend/src/pages/project-file-order.js";

const entries = [
  { name: "pack10.zip", type: "file", size: 0, modifiedAt: "2026-12-03T10:00:00Z" },
  { name: "02_业务分析文档", type: "directory", modifiedAt: "2026-12-04T10:00:00Z" },
  { name: "pack2.zip", type: "file", size: 210, modifiedAt: "2026-12-02T10:00:00Z" },
  { name: "01_部署包", type: "directory", modifiedAt: "2026-12-01T10:00:00Z" },
  { name: "draft.txt", type: "file", modifiedAt: "invalid" },
];
const names = (items: { name: string }[]) => items.map(item => item.name);

test("project folders and files form separate sections from only the requested directory", () => {
  const { ordered, folders, files } = directoryContents(entries, "", "name");
  assert.deepEqual(names(folders), ["01_部署包", "02_业务分析文档"]);
  assert.deepEqual(names(files), ["draft.txt", "pack2.zip", "pack10.zip"]);
  assert.deepEqual(ordered, [...folders, ...files]);
  assert.equal(entries[0].name, "pack10.zip");
});

test("folder filter updates both groups and ignores case and outer whitespace", () => {
  const { folders, files } = directoryContents(entries, " PACK ", "nameDesc");
  assert.deepEqual(folders, []);
  assert.deepEqual(names(files), ["pack10.zip", "pack2.zip"]);
  assert.deepEqual(names(directoryContents(entries, "部署", "name").folders), ["01_部署包"]);
  assert.deepEqual(directoryContents(entries, "missing", "name"), { ordered: [], folders: [], files: [] });
});

test("each level sorts by date or size with folders first and missing values last", () => {
  const ordered = (sort: Parameters<typeof orderEntries>[1]) => names(orderEntries(entries, sort));
  assert.deepEqual(ordered("newest"), ["02_业务分析文档", "01_部署包", "pack10.zip", "pack2.zip", "draft.txt"]);
  assert.deepEqual(ordered("oldest"), ["01_部署包", "02_业务分析文档", "pack2.zip", "pack10.zip", "draft.txt"]);
  assert.deepEqual(ordered("largest"), ["01_部署包", "02_业务分析文档", "pack2.zip", "pack10.zip", "draft.txt"]);
  assert.deepEqual(ordered("smallest"), ["01_部署包", "02_业务分析文档", "pack10.zip", "pack2.zip", "draft.txt"]);
  assert.deepEqual(names(orderEntries([{name: "z", size: 5}, {name: "a", size: 5}], "largest")), ["a", "z"]);
});
