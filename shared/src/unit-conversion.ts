import Decimal from "decimal.js";

const PreciseDecimal = Decimal.clone({
  precision: 40,
  rounding: Decimal.ROUND_HALF_UP,
});

export type UnitCategory =
  | "LENGTH"
  | "AREA"
  | "WEIGHT"
  | "VOLUME"
  | "COUNT"
  | "PACKAGING"
  | "TIME"
  | "SERVICE"
  | "CUSTOM";

export type ConversionUnit = {
  code: string;
  category: UnitCategory;
  factorToCanonical: string | number | null;
};

export type AreaCalculationInput = {
  width: string | number;
  height: string | number;
  dimensionUnit: ConversionUnit;
  billingUnit: ConversionUnit;
  quantity?: string | number;
};

function positiveDecimal(value: string | number, field: string): Decimal {
  const result = new PreciseDecimal(value);

  if (!result.isFinite() || result.isNegative()) {
    throw new Error(`${field} must be a valid non-negative number.`);
  }

  return result;
}

function conversionFactor(unit: ConversionUnit): Decimal {
  if (unit.factorToCanonical === null) {
    throw new Error(`Unit ${unit.code} has no universal conversion factor.`);
  }

  const factor = new PreciseDecimal(unit.factorToCanonical);

  if (!factor.isFinite() || !factor.isPositive()) {
    throw new Error(`Unit ${unit.code} has an invalid conversion factor.`);
  }

  return factor;
}

/**
 * Converts a quantity between units of the same category.
 * factorToCanonical means canonical units represented by one selected unit.
 */
export function convertUnitQuantity(
  quantity: string | number,
  fromUnit: ConversionUnit,
  toUnit: ConversionUnit,
): Decimal {
  if (fromUnit.category !== toUnit.category) {
    throw new Error("Units must belong to the same category.");
  }

  const amount = positiveDecimal(quantity, "Quantity");
  const fromFactor = conversionFactor(fromUnit);
  const toFactor = conversionFactor(toUnit);

  return amount.mul(fromFactor).div(toFactor);
}

/**
 * Calculates rectangular area from width and height, then converts
 * the resulting area into the selected billing unit.
 *
 * Length factors use canonical MM.
 * Area factors use canonical SQMM.
 */
export function calculateAreaBillingQuantity(
  input: AreaCalculationInput,
): Decimal {
  const {
    width,
    height,
    dimensionUnit,
    billingUnit,
    quantity = 1,
  } = input;

  if (dimensionUnit.category !== "LENGTH") {
    throw new Error("Dimension unit must belong to LENGTH.");
  }

  if (billingUnit.category !== "AREA") {
    throw new Error("Billing unit must belong to AREA.");
  }

  const widthValue = positiveDecimal(width, "Width");
  const heightValue = positiveDecimal(height, "Height");
  const multiplier = positiveDecimal(quantity, "Quantity");

  const lengthFactor = conversionFactor(dimensionUnit);
  const areaFactor = conversionFactor(billingUnit);

  const widthInMm = widthValue.mul(lengthFactor);
  const heightInMm = heightValue.mul(lengthFactor);

  const areaInSqMm = widthInMm.mul(heightInMm).mul(multiplier);

  return areaInSqMm.div(areaFactor);
}

/**
 * Formats a calculated quantity for display only.
 * Do not use this rounded value for subsequent calculations.
 */
export function formatUnitQuantity(
  value: Decimal,
  decimalPlaces: number,
): string {
  if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > 12) {
    throw new Error("Decimal places must be between 0 and 12.");
  }

  return value.toFixed(decimalPlaces);
}

/**
 * Rounds a monetary amount at the monetary boundary.
 */
export function roundMoney(value: Decimal.Value): Decimal {
  return new PreciseDecimal(value).toDecimalPlaces(
    2,
    PreciseDecimal.ROUND_HALF_UP,
  );
}
