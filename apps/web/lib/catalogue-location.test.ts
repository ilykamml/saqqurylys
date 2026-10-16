import assert from "node:assert/strict";
import test from "node:test";
import { catalogueCardLocation, catalogueLocation, catalogueOrigin, documentReturnLocation } from "./catalogue-location";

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

test("material versions and reports carry the same catalogue through nested return locations", () => {
  const catalogue = "/?lang=ru&regionId=oskemen&view=map&zone=yellow&page=2&selected=project-a";
  const project = `/projects/project-a?${new URLSearchParams({ lang: "ru", tab: "history", from: catalogue })}#event-capture`;
  const material = `/materials/material-a?${new URLSearchParams({ lang: "ru", version: "historical-version", from: project })}#fragment-evidence`;
  const report = `/reports/report-a?${new URLSearchParams({ lang: "ru", from: material })}`;
  for (const location of [project, material, report]) {
    assert.equal(documentReturnLocation(location), location);
    assert.equal(catalogueOrigin(location), catalogue);
  }
  for (const location of ["//outside.example/projects/id", "/\\outside.example/projects/id", "/api/admin/jobs", "/projects/id/extra", "https://outside.example/projects/id"]) assert.equal(documentReturnLocation(location), null);
  assert.equal(catalogueOrigin("/materials/id?from=https%3A%2F%2Foutside.example%2F"), null);
  assert.equal(catalogueOrigin("/materials/id"), null);
});

test("same-material version hops retain the real parent without creating a return loop", () => {
  const catalogue = "/?lang=ru&regionId=oskemen&view=map&stage=construction&selected=project-a";
  const project = `/projects/project-a?${new URLSearchParams({ tab: "history", from: catalogue })}#event-source`;
  const first = `/materials/material-a?${new URLSearchParams({ version: "v1", from: project })}#fragment-one`;
  const next = `/materials/material-a?${new URLSearchParams({ version: "v2", from: first })}`;
  assert.equal(documentReturnLocation(catalogue), catalogue);
  assert.equal(documentReturnLocation(next, "/materials/material-a"), project);
  assert.equal(catalogueOrigin(documentReturnLocation(next, "/materials/material-a")!), catalogue);
  assert.equal(documentReturnLocation(next, "/materials/material-b"), next);
  assert.equal(documentReturnLocation("/materials/material-a?version=v1", "/materials/material-a"), null);
});

test("unwrapping version returns never admits an external or non-document destination", () => {
  for (const from of ["https://outside.example/projects/id", "//outside.example/projects/id", "/\\outside.example/projects/id", "/api/admin/jobs"]) {
    const material = `/materials/material-a?${new URLSearchParams({ from })}`;
    assert.equal(documentReturnLocation(material, "/materials/material-a"), null);
  }
});
