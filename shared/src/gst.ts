/**
 * Shared Indian GST validation utilities.
 *
 * These checks validate structure and checksum only.
 * They do not establish whether a GST registration is active.
 */

export const GST_REGISTRATION_TYPES = [
  "REGULAR",
  "COMPOSITION",
  "UNREGISTERED",
  "SEZ",
  "GOVERNMENT",
  "OTHER",
] as const;

export type GstRegistrationType =
  (typeof GST_REGISTRATION_TYPES)[number];

export const INDIAN_GST_STATES = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "28": "Andhra Pradesh (Old Code)",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
} as const;

export type IndianGstStateCode = keyof typeof INDIAN_GST_STATES;

export type GstValidationResult = {
  valid: boolean;
  normalized: string;
  errors: string[];
};

const GSTIN_BODY_LENGTH = 14;
const BASE36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function normalizeGstin(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

export function normalizePan(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

export function normalizeStateCode(
  value: string | null | undefined,
): string {
  const normalized = (value ?? "").trim();
  if (!normalized) return "";
  return normalized.padStart(2, "0");
}

export function isValidPan(value: string | null | undefined): boolean {
  const pan = normalizePan(value);
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan);
}

function base36Value(character: string): number {
  return BASE36.indexOf(character);
}

/**
 * GSTIN checksum: base-36 mod-36 check character.
 */
function calculateGstinCheckCharacter(body: string): string | null {
  if (body.length !== GSTIN_BODY_LENGTH) return null;

  let factor = 2;
  let sum = 0;

  for (let index = body.length - 1; index >= 0; index -= 1) {
    const value = base36Value(body[index]);

    if (value < 0) return null;

    const product = value * factor;
    sum += Math.floor(product / 36) + (product % 36);
    factor = factor === 2 ? 1 : 2;
  }

  return BASE36[(36 - (sum % 36)) % 36];
}

export function isValidGstStateCode(
  value: string | null | undefined,
): value is IndianGstStateCode {
  const code = normalizeStateCode(value);
  return Object.prototype.hasOwnProperty.call(INDIAN_GST_STATES, code);
}

export function getGstStateName(
  value: string | null | undefined,
): string | undefined {
  const code = normalizeStateCode(value);
  if (!isValidGstStateCode(code)) return undefined;
  return INDIAN_GST_STATES[code];
}

export function validateGstin(
  value: string | null | undefined,
  options: {
    pan?: string | null;
    stateCode?: string | null;
  } = {},
): GstValidationResult {
  const gstin = normalizeGstin(value);
  const errors: string[] = [];

  if (!gstin) {
    errors.push("GSTIN is required.");
    return { valid: false, normalized: gstin, errors };
  }

  if (gstin.length !== 15) {
    errors.push("GSTIN must contain exactly 15 characters.");
    return { valid: false, normalized: gstin, errors };
  }

  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
    errors.push("GSTIN format is invalid.");
    return { valid: false, normalized: gstin, errors };
  }

  const stateCode = gstin.slice(0, 2);
  const embeddedPan = gstin.slice(2, 12);
  const suppliedPan = normalizePan(options.pan);
  const suppliedStateCode = options.stateCode
    ? normalizeStateCode(options.stateCode)
    : "";

  if (!isValidGstStateCode(stateCode)) {
    errors.push(`GSTIN contains an unknown state code: ${stateCode}.`);
  }

  if (!isValidPan(embeddedPan)) {
    errors.push("GSTIN contains an invalid embedded PAN.");
  }

  if (suppliedPan && !isValidPan(suppliedPan)) {
    errors.push("PAN format is invalid.");
  } else if (suppliedPan && suppliedPan !== embeddedPan) {
    errors.push("PAN does not match the PAN embedded in GSTIN.");
  }

  if (suppliedStateCode && !isValidGstStateCode(suppliedStateCode)) {
    errors.push("State code is invalid.");
  } else if (suppliedStateCode && suppliedStateCode !== stateCode) {
    errors.push("State code does not match the GSTIN state code.");
  }

  const expectedCheckCharacter =
    calculateGstinCheckCharacter(gstin.slice(0, GSTIN_BODY_LENGTH));

  if (!expectedCheckCharacter || gstin[14] !== expectedCheckCharacter) {
    errors.push("GSTIN checksum is invalid.");
  }

  return {
    valid: errors.length === 0,
    normalized: gstin,
    errors,
  };
}

export function isValidGstRegistrationType(
  value: string | null | undefined,
): value is GstRegistrationType {
  return GST_REGISTRATION_TYPES.includes(
    (value ?? "").trim().toUpperCase() as GstRegistrationType,
  );
}

/**
 * Validates optional party GST details.
 * GSTIN may be absent for an unregistered party.
 */
export function validatePartyGstDetails(input: {
  gstin?: string | null;
  pan?: string | null;
  stateCode?: string | null;
  registrationType?: string | null;
}): GstValidationResult {
  const gstin = normalizeGstin(input.gstin);
  const pan = normalizePan(input.pan);
  const registrationType = (input.registrationType ?? "")
    .trim()
    .toUpperCase();

  const errors: string[] = [];

  if (registrationType && !isValidGstRegistrationType(registrationType)) {
    errors.push("GST registration type is invalid.");
  }

  if (pan && !isValidPan(pan)) {
    errors.push("PAN format is invalid.");
  }

  if (input.stateCode && !isValidGstStateCode(input.stateCode)) {
    errors.push("State code is invalid.");
  }

  if (gstin) {
    const result = validateGstin(gstin, {
      pan: pan || undefined,
      stateCode: input.stateCode || undefined,
    });
    errors.push(...result.errors);
  } else if (
    registrationType &&
    registrationType !== "UNREGISTERED"
  ) {
    errors.push("GSTIN is required for this registration type.");
  }

  return {
    valid: errors.length === 0,
    normalized: gstin,
    errors,
  };
}
