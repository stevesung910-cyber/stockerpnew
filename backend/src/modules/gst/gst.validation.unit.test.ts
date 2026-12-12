import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeGstin,
  normalizePan,
  normalizeStateCode,
  isValidPan,
  isValidGstStateCode,
  getGstStateName,
  isValidGstRegistrationType,
  validateGstin,
  validatePartyGstDetails,
} from "@stockerp/shared";

const VALID_GSTIN = "27AAPFU0939F1ZV";
const VALID_PAN = "AAPFU0939F";

describe("Indian GST validation", () => {
  it("normalizes GSTIN and PAN consistently", () => {
    assert.equal(normalizeGstin(" 27aapfu0939f1zv "), VALID_GSTIN);
    assert.equal(normalizePan(" aapfu0939f "), VALID_PAN);
    assert.equal(normalizeStateCode("7"), "07");
    assert.equal(normalizeStateCode(""), "");
  });

  it("validates PAN format", () => {
    assert.equal(isValidPan(VALID_PAN), true);
    assert.equal(isValidPan("AAPFU09391"), false);
    assert.equal(isValidPan("12345ABCDE"), false);
  });

  it("validates supported state codes and names", () => {
    assert.equal(isValidGstStateCode("27"), true);
    assert.equal(isValidGstStateCode("7"), true);
    assert.equal(isValidGstStateCode("99"), false);
    assert.equal(getGstStateName("27"), "Maharashtra");
    assert.equal(getGstStateName("99"), undefined);
  });

  it("accepts a correctly formatted GSTIN with a valid checksum", () => {
    const result = validateGstin(VALID_GSTIN);

    assert.equal(result.valid, true);
    assert.equal(result.normalized, VALID_GSTIN);
    assert.deepEqual(result.errors, []);
  });

  it("rejects an incorrect GSTIN checksum", () => {
    const result = validateGstin("27AAPFU0939F1ZW");

    assert.equal(result.valid, false);
    assert.ok(result.errors.includes("GSTIN checksum is invalid."));
  });

  it("rejects invalid GSTIN length and format", () => {
    assert.equal(validateGstin("27AAPFU0939F1Z").valid, false);
    assert.ok(validateGstin("27ABCDE1234F0Z0").errors.includes(
      "GSTIN format is invalid.",
    ));
  });

  it("checks supplied PAN against the PAN embedded in GSTIN", () => {
    assert.equal(
      validateGstin(VALID_GSTIN, { pan: VALID_PAN }).valid,
      true,
    );

    const result = validateGstin(VALID_GSTIN, {
      pan: "ABCDE1234F",
    });

    assert.equal(result.valid, false);
    assert.ok(result.errors.includes(
      "PAN does not match the PAN embedded in GSTIN.",
    ));
  });

  it("checks supplied state code against GSTIN state code", () => {
    assert.equal(
      validateGstin(VALID_GSTIN, { stateCode: "27" }).valid,
      true,
    );

    const result = validateGstin(VALID_GSTIN, {
      stateCode: "29",
    });

    assert.equal(result.valid, false);
    assert.ok(result.errors.includes(
      "State code does not match the GSTIN state code.",
    ));
  });

  it("recognizes supported GST registration categories", () => {
    for (const type of [
      "REGULAR",
      "COMPOSITION",
      "UNREGISTERED",
      "SEZ",
      "GOVERNMENT",
      "OTHER",
    ]) {
      assert.equal(isValidGstRegistrationType(type), true);
    }

    assert.equal(isValidGstRegistrationType("INVALID"), false);
  });

  it("allows an unregistered party without GSTIN", () => {
    const result = validatePartyGstDetails({
      registrationType: "UNREGISTERED",
      stateCode: "27",
    });

    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("requires GSTIN for a regular registered party", () => {
    const result = validatePartyGstDetails({
      registrationType: "REGULAR",
      stateCode: "27",
    });

    assert.equal(result.valid, false);
    assert.ok(result.errors.includes(
      "GSTIN is required for this registration type.",
    ));
  });

  it("rejects invalid party GST details", () => {
    const result = validatePartyGstDetails({
      registrationType: "INVALID",
      gstin: VALID_GSTIN,
      pan: "INVALID",
      stateCode: "99",
    });

    assert.equal(result.valid, false);
    assert.ok(result.errors.includes("GST registration type is invalid."));
    assert.ok(result.errors.includes("PAN format is invalid."));
    assert.ok(result.errors.includes("State code is invalid."));
  });
});
