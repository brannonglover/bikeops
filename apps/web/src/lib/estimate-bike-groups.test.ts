import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { estimateBikeName, groupEstimateItemsByBike, WHOLE_JOB_LABEL } from "./estimate-bike-groups";

type Item = { id: string; jobBikeId: string | null; total: number };
const total = (i: Item) => i.total;
const bikes = [
  { id: "a", name: "Trek Domane" },
  { id: "b", name: "Kid's bike" },
];

describe("groupEstimateItemsByBike", () => {
  it("returns one unnamed group for a single-bike job", () => {
    const items: Item[] = [{ id: "1", jobBikeId: "a", total: 10 }];
    const groups = groupEstimateItemsByBike(items, [bikes[0]], total);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].name, null);
    assert.equal(groups[0].subtotal, 10);
  });

  it("returns one unnamed group when no line is tied to a bike", () => {
    const items: Item[] = [{ id: "1", jobBikeId: null, total: 10 }];
    const groups = groupEstimateItemsByBike(items, bikes, total);
    assert.deepEqual(
      groups.map((g) => g.name),
      [null]
    );
  });

  it("breaks lines out per bike in bike order, whole-job lines last, with subtotals", () => {
    const items: Item[] = [
      { id: "1", jobBikeId: null, total: 5 },
      { id: "2", jobBikeId: "b", total: 20.1 },
      { id: "3", jobBikeId: "a", total: 30 },
      { id: "4", jobBikeId: "b", total: 0.2 },
    ];
    const groups = groupEstimateItemsByBike(items, bikes, total);
    assert.deepEqual(
      groups.map((g) => [g.name, g.items.map((i) => i.id), g.subtotal]),
      [
        ["Trek Domane", ["3"], 30],
        ["Kid's bike", ["2", "4"], 20.3],
        [WHOLE_JOB_LABEL, ["1"], 5],
      ]
    );
  });

  it("files lines for a bike no longer on the job under the whole job", () => {
    const items: Item[] = [
      { id: "1", jobBikeId: "a", total: 1 },
      { id: "2", jobBikeId: "gone", total: 2 },
    ];
    const groups = groupEstimateItemsByBike(items, bikes, total);
    assert.deepEqual(
      groups.map((g) => [g.jobBikeId, g.items.map((i) => i.id)]),
      [
        ["a", ["1"]],
        [null, ["2"]],
      ]
    );
  });

  it("keeps empty bikes when asked, for the builder", () => {
    const groups = groupEstimateItemsByBike([] as Item[], bikes, total, { keepEmpty: true });
    assert.deepEqual(
      groups.map((g) => g.jobBikeId),
      ["a", "b", null]
    );
  });
});

describe("estimateBikeName", () => {
  it("prefers the nickname, then make and model", () => {
    assert.equal(estimateBikeName({ make: "Trek", model: "FX", nickname: " Commuter " }), "Commuter");
    assert.equal(estimateBikeName({ make: "Trek", model: "FX", nickname: "" }), "Trek FX");
    assert.equal(estimateBikeName({ make: "Trek", model: null }), "Trek");
  });
});
