import assert from "node:assert/strict";
import test from "node:test";
import { catalogueCardLocation, catalogueLocation } from "./catalogue-location";

test("returning to a loaded photo card retains city, every filter and the loaded depth", () => {
  const from = "/?lang=kz&regionId=oskemen&stage=paused&basis=permit&reportStatus=missing&sort=updated_asc&zone=yellow&factor=R4&dataAvailability=partial&includeHistory=true&view=photo&q=ЖК";
  const restored = new URL(catalogueCardLocation(from, "project-target", 3), "https://example.test");
  for (const [key, value] of new URL(from, restored).searchParams) assert.equal(restored.searchParams.get(key), value);
  assert.equal(restored.searchParams.get("page"), "3");
  assert.equal(restored.hash, "#catalogue-project-target");
  assert.equal(catalogueLocation(restored.pathname + restored.search + restored.hash), restored.pathname + restored.search + restored.hash);
});

test("only same-origin catalogue routes can be used as return destinations", () => {
  for (const value of ["https://example.test/", "//example.test/", "/\\example.test/", "/projects/id?view=map", "javascript:alert(1)"]) assert.equal(catalogueLocation(value), null);
  assert.equal(catalogueLocation("/?lang=ru&view=map&page=2&selected=project-a"), "/?lang=ru&view=map&page=2&selected=project-a");
  assert.equal(catalogueCardLocation("/?view=photo&page=9", "project-a", 1), "/?view=photo#catalogue-project-a");
});
