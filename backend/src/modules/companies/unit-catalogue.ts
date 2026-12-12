import { UnitCategory } from "../../database/generated";

export type UnitSeed = {
  code: string;
  name: string;
  symbol: string;
  category: UnitCategory;
  factorToCanonical: string | null;
  decimalPlaces: number;
};

export const STANDARD_UNITS: readonly UnitSeed[] = [
  // Length — canonical unit: MM
  { code: "MM", name: "Millimetre", symbol: "mm", category: UnitCategory.LENGTH, factorToCanonical: "1", decimalPlaces: 4 },
  { code: "CM", name: "Centimetre", symbol: "cm", category: UnitCategory.LENGTH, factorToCanonical: "10", decimalPlaces: 4 },
  { code: "M", name: "Metre", symbol: "m", category: UnitCategory.LENGTH, factorToCanonical: "1000", decimalPlaces: 4 },
  { code: "KM", name: "Kilometre", symbol: "km", category: UnitCategory.LENGTH, factorToCanonical: "1000000", decimalPlaces: 4 },
  { code: "IN", name: "Inch", symbol: "in", category: UnitCategory.LENGTH, factorToCanonical: "25.4", decimalPlaces: 4 },
  { code: "FT", name: "Foot", symbol: "ft", category: UnitCategory.LENGTH, factorToCanonical: "304.8", decimalPlaces: 4 },
  { code: "YD", name: "Yard", symbol: "yd", category: UnitCategory.LENGTH, factorToCanonical: "914.4", decimalPlaces: 4 },
  { code: "RFT", name: "Running Foot", symbol: "rft", category: UnitCategory.LENGTH, factorToCanonical: "304.8", decimalPlaces: 4 },
  { code: "RMT", name: "Running Metre", symbol: "rmt", category: UnitCategory.LENGTH, factorToCanonical: "1000", decimalPlaces: 4 },

  // Area — canonical unit: SQMM
  { code: "SQMM", name: "Square Millimetre", symbol: "mm²", category: UnitCategory.AREA, factorToCanonical: "1", decimalPlaces: 6 },
  { code: "SQCM", name: "Square Centimetre", symbol: "cm²", category: UnitCategory.AREA, factorToCanonical: "100", decimalPlaces: 6 },
  { code: "SQM", name: "Square Metre", symbol: "m²", category: UnitCategory.AREA, factorToCanonical: "1000000", decimalPlaces: 6 },
  { code: "SQFT", name: "Square Foot", symbol: "ft²", category: UnitCategory.AREA, factorToCanonical: "92903.04", decimalPlaces: 2 },
  { code: "SQYD", name: "Square Yard", symbol: "yd²", category: UnitCategory.AREA, factorToCanonical: "836127.36", decimalPlaces: 6 },
  { code: "SQIN", name: "Square Inch", symbol: "in²", category: UnitCategory.AREA, factorToCanonical: "645.16", decimalPlaces: 6 },

  // Weight — canonical unit: MG
  { code: "MG", name: "Milligram", symbol: "mg", category: UnitCategory.WEIGHT, factorToCanonical: "1", decimalPlaces: 6 },
  { code: "GM", name: "Gram", symbol: "g", category: UnitCategory.WEIGHT, factorToCanonical: "1000", decimalPlaces: 6 },
  { code: "KG", name: "Kilogram", symbol: "kg", category: UnitCategory.WEIGHT, factorToCanonical: "1000000", decimalPlaces: 6 },
  { code: "QUINTAL", name: "Quintal", symbol: "q", category: UnitCategory.WEIGHT, factorToCanonical: "100000000", decimalPlaces: 6 },
  { code: "TONNE", name: "Metric Tonne", symbol: "t", category: UnitCategory.WEIGHT, factorToCanonical: "1000000000", decimalPlaces: 6 },
  { code: "LB", name: "Pound", symbol: "lb", category: UnitCategory.WEIGHT, factorToCanonical: "453592.37", decimalPlaces: 6 },
  { code: "OZ", name: "Ounce", symbol: "oz", category: UnitCategory.WEIGHT, factorToCanonical: "28349.523125", decimalPlaces: 6 },

  // Volume — canonical unit: ML
  { code: "ML", name: "Millilitre", symbol: "ml", category: UnitCategory.VOLUME, factorToCanonical: "1", decimalPlaces: 6 },
  { code: "L", name: "Litre", symbol: "L", category: UnitCategory.VOLUME, factorToCanonical: "1000", decimalPlaces: 6 },
  { code: "KL", name: "Kilolitre", symbol: "kL", category: UnitCategory.VOLUME, factorToCanonical: "1000000", decimalPlaces: 6 },
  { code: "CC", name: "Cubic Centimetre", symbol: "cc", category: UnitCategory.VOLUME, factorToCanonical: "1", decimalPlaces: 6 },
  { code: "M3", name: "Cubic Metre", symbol: "m³", category: UnitCategory.VOLUME, factorToCanonical: "1000000", decimalPlaces: 6 },
  { code: "CFT", name: "Cubic Foot", symbol: "ft³", category: UnitCategory.VOLUME, factorToCanonical: "28316.846592", decimalPlaces: 6 },
  { code: "CUIN", name: "Cubic Inch", symbol: "in³", category: UnitCategory.VOLUME, factorToCanonical: "16.387064", decimalPlaces: 6 },
  { code: "GALLON", name: "Gallon (standard not configured)", symbol: "gal", category: UnitCategory.VOLUME, factorToCanonical: null, decimalPlaces: 6 },

  // Count — canonical unit: PCS
  { code: "PCS", name: "Pieces", symbol: "pcs", category: UnitCategory.COUNT, factorToCanonical: "1", decimalPlaces: 0 },
  { code: "NOS", name: "Numbers", symbol: "nos", category: UnitCategory.COUNT, factorToCanonical: "1", decimalPlaces: 0 },
  { code: "UNIT", name: "Unit", symbol: "unit", category: UnitCategory.COUNT, factorToCanonical: "1", decimalPlaces: 0 },
  { code: "EA", name: "Each", symbol: "ea", category: UnitCategory.COUNT, factorToCanonical: "1", decimalPlaces: 0 },
  { code: "SET", name: "Set", symbol: "set", category: UnitCategory.COUNT, factorToCanonical: null, decimalPlaces: 0 },
  { code: "PAIR", name: "Pair", symbol: "pair", category: UnitCategory.COUNT, factorToCanonical: "2", decimalPlaces: 0 },
  { code: "DOZEN", name: "Dozen", symbol: "doz", category: UnitCategory.COUNT, factorToCanonical: "12", decimalPlaces: 0 },

  // Packaging — item-specific conversions only
  { code: "BOX", name: "Box", symbol: "box", category: UnitCategory.PACKAGING, factorToCanonical: null, decimalPlaces: 4 },
  { code: "PACK", name: "Pack", symbol: "pack", category: UnitCategory.PACKAGING, factorToCanonical: null, decimalPlaces: 4 },
  { code: "CARTON", name: "Carton", symbol: "ctn", category: UnitCategory.PACKAGING, factorToCanonical: null, decimalPlaces: 4 },
  { code: "BUNDLE", name: "Bundle", symbol: "bundle", category: UnitCategory.PACKAGING, factorToCanonical: null, decimalPlaces: 4 },

  // Time — canonical unit: SECOND; calendar units are not fixed-duration
  { code: "SECOND", name: "Second", symbol: "s", category: UnitCategory.TIME, factorToCanonical: "1", decimalPlaces: 4 },
  { code: "MINUTE", name: "Minute", symbol: "min", category: UnitCategory.TIME, factorToCanonical: "60", decimalPlaces: 4 },
  { code: "HOUR", name: "Hour", symbol: "h", category: UnitCategory.TIME, factorToCanonical: "3600", decimalPlaces: 4 },
  { code: "DAY", name: "Day", symbol: "day", category: UnitCategory.TIME, factorToCanonical: "86400", decimalPlaces: 4 },
  { code: "WEEK", name: "Week", symbol: "week", category: UnitCategory.TIME, factorToCanonical: "604800", decimalPlaces: 4 },
  { code: "MONTH", name: "Calendar Month", symbol: "month", category: UnitCategory.TIME, factorToCanonical: null, decimalPlaces: 4 },
  { code: "YEAR", name: "Calendar Year", symbol: "year", category: UnitCategory.TIME, factorToCanonical: null, decimalPlaces: 4 },

  // Service — no universal conversion factor
  { code: "JOB", name: "Job", symbol: "job", category: UnitCategory.SERVICE, factorToCanonical: null, decimalPlaces: 4 },
  { code: "WORK", name: "Work", symbol: "work", category: UnitCategory.SERVICE, factorToCanonical: null, decimalPlaces: 4 },
  { code: "VISIT", name: "Visit", symbol: "visit", category: UnitCategory.SERVICE, factorToCanonical: null, decimalPlaces: 0 },
  { code: "TRIP", name: "Trip", symbol: "trip", category: UnitCategory.SERVICE, factorToCanonical: null, decimalPlaces: 0 },
  { code: "SHIFT", name: "Shift", symbol: "shift", category: UnitCategory.SERVICE, factorToCanonical: null, decimalPlaces: 0 },
];
