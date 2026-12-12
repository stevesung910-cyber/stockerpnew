import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Printer, Trash2 } from "lucide-react";
import { PageHeading, Panel, Button } from "../../components/ui";
import { api } from "../../services/api";
import Decimal from "decimal.js";
import {
  calculateAreaBillingQuantity,
  convertUnitQuantity,
  formatUnitQuantity,
  type UnitCategory,
} from "@stockerp/shared";
import "./quotation.css";

type CompanyProfile = {
  name: string;
  legalName?: string;
  logoUrl?: string;
  gstin?: string;
  pan?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  pinCode?: string;
  phone?: string;
  email?: string;
  website?: string;
  bankName?: string;
  bankAccountName?: string;
  bankAccountNumber?: string;
  bankIfsc?: string;
  authorizedSignatory?: string;
  qrCodeUrl?: string;
};

type Measurement = "AREA" | "PIECES" | "LENGTH" | "WEIGHT" | "SERVICE" | "CUSTOM";

type CompanyUnit = {
  id: string;
  code: string;
  name: string;
  symbol: string;
  category: UnitCategory | null;
  factorToCanonical: string | number | null;
  decimalPlaces: number;
  active: boolean;
  isSystemDefined: boolean;
};

const UNIT_CATEGORY_BY_MEASUREMENT: Record<Measurement, UnitCategory> = {
  AREA: "AREA",
  PIECES: "COUNT",
  LENGTH: "LENGTH",
  WEIGHT: "WEIGHT",
  SERVICE: "SERVICE",
  CUSTOM: "CUSTOM",
};

const PREFERRED_UNIT_BY_MEASUREMENT: Partial<Record<Measurement, string>> = {
  AREA: "SQFT",
  PIECES: "PCS",
  LENGTH: "FT",
  WEIGHT: "KG",
  SERVICE: "JOB",
};

type QuoteLine = {
  id: number;
  description: string;
  hsn: string;
  measurement: Measurement;
  width: string;
  height: string;
  length: string;
  dimensionUnit: string;
  quantity: string;
  unit: string;
  rate: string;
  gstRate: string;
  discount: string;
};

const newLine = (id: number): QuoteLine => ({
  id,
  description: "",
  hsn: "",
  measurement: "PIECES",
  width: "",
  height: "",
  length: "",
  dimensionUnit: "FT",
  quantity: "1",
  unit: "PCS",
  rate: "0",
  gstRate: "18",
  discount: "0",
});

const money = (value: Decimal.Value) => preciseMoney(value);

const QuoteDecimal = Decimal.clone({
  precision: 40,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO = new QuoteDecimal(0);

function decimalValue(value: string | number) {
  try {
    const parsed = new QuoteDecimal(value || 0);
    return parsed.isFinite() && parsed.isPositive() ? parsed : ZERO;
  } catch {
    return ZERO;
  }
}

function preciseMoney(value: Decimal.Value): string {
  const rounded = new QuoteDecimal(value).toDecimalPlaces(
    2,
    QuoteDecimal.ROUND_HALF_UP,
  );

  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(rounded.toNumber());
}


function lineValues(
  line: QuoteLine,
  unitsByCode: Map<string, CompanyUnit & { category: UnitCategory }>,
) {
  const quantity = decimalValue(line.quantity);
  let measuredQuantity = quantity;
  let calculationError: string | null = null;

  try {
    if (line.measurement === "AREA") {
      const dimensionUnit = unitsByCode.get(line.dimensionUnit);
      const billingUnit = unitsByCode.get(line.unit);

      if (!dimensionUnit || !billingUnit ||
          dimensionUnit.category !== "LENGTH" ||
          billingUnit.category !== "AREA") {
        throw new Error("Select valid length and area units.");
      }

      measuredQuantity = new QuoteDecimal(
        calculateAreaBillingQuantity({
          width: line.width || "0",
          height: line.height || "0",
          dimensionUnit,
          billingUnit,
          quantity: line.quantity || "0",
        }).toString(),
      );
    } else if (line.measurement === "LENGTH") {
      const dimensionUnit = unitsByCode.get(line.dimensionUnit);
      const billingUnit = unitsByCode.get(line.unit);

      if (!dimensionUnit || !billingUnit ||
          dimensionUnit.category !== "LENGTH" ||
          billingUnit.category !== "LENGTH") {
        throw new Error("Select valid length units.");
      }

      measuredQuantity = new QuoteDecimal(
        convertUnitQuantity(
          line.length || "0",
          dimensionUnit,
          billingUnit,
        ).toString(),
      ).mul(quantity);
    }

    const gross = measuredQuantity.mul(decimalValue(line.rate));
    const discount = QuoteDecimal.min(gross, decimalValue(line.discount));
    const taxable = QuoteDecimal.max(ZERO, gross.minus(discount));
    const tax = taxable.mul(decimalValue(line.gstRate)).div(100);

    return {
      measuredQuantity,
      gross,
      discount,
      taxable,
      tax,
      total: taxable.plus(tax),
      calculationError,
    };
  } catch (error) {
    calculationError = error instanceof Error
      ? error.message
      : "Unable to calculate this line.";

    return {
      measuredQuantity: ZERO,
      gross: ZERO,
      discount: ZERO,
      taxable: ZERO,
      tax: ZERO,
      total: ZERO,
      calculationError,
    };
  }
}

function amountInWords(value: Decimal.Value) {
  const rounded = new QuoteDecimal(value).toDecimalPlaces(
    0,
    QuoteDecimal.ROUND_HALF_UP,
  );
  if (rounded.isZero()) return "Rupees Zero Only";
  return `Rupees ${rounded.toFixed(0)} Only`;
}

export function QuotationPage() {
  const companyQuery = useQuery({
    queryKey: ["company-current", "quotation"],
    queryFn: () => api<{ company: CompanyProfile }>("/companies/current"),
  });

  const company = companyQuery.data?.company;

  const unitsQuery = useQuery({
    queryKey: ["quotation-units"],
    queryFn: () => api<{ units: CompanyUnit[] }>("/units"),
  });

  const activeUnits = (unitsQuery.data?.units ?? []).filter(
    (unit): unit is CompanyUnit & { category: UnitCategory } =>
      unit.active && unit.category !== null
  );

  const unitsByCode = new Map(activeUnits.map(unit => [unit.code, unit]));

  const unitsForCategory = (category: UnitCategory) =>
    activeUnits.filter(unit => unit.category === category);

  const defaultUnitForMeasurement = (measurement: Measurement) => {
    const categoryUnits = unitsForCategory(UNIT_CATEGORY_BY_MEASUREMENT[measurement]);
    const preferredCode = PREFERRED_UNIT_BY_MEASUREMENT[measurement];
    return categoryUnits.find(unit => unit.code === preferredCode)?.code
      ?? categoryUnits[0]?.code
      ?? "";
  };

  const [quotationNo, setQuotationNo] = useState("DRAFT");
  const [quotationDate, setQuotationDate] = useState(new Date().toISOString().slice(0, 10));
  const [validUntil, setValidUntil] = useState("");
  const [vendorCode, setVendorCode] = useState("");
  const [contactPerson, setContactPerson] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerGstin, setCustomerGstin] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [billingAddress, setBillingAddress] = useState("");
  const [shippingAddress, setShippingAddress] = useState("");
  const [sameAddress, setSameAddress] = useState(false);
  const [documentDiscount, setDocumentDiscount] = useState("0");
  const [documentDiscountType, setDocumentDiscountType] = useState<"AMOUNT" | "PERCENT">("AMOUNT");
  const [remarks, setRemarks] = useState("");
  const [lines, setLines] = useState<QuoteLine[]>([newLine(1)]);
  const [preview, setPreview] = useState(false);
  const [printRequested, setPrintRequested] = useState(false);

  useEffect(() => {
    if (!preview || !printRequested) return;

    const timer = window.setTimeout(() => {
      window.print();
      setPrintRequested(false);
    }, 250);

    return () => window.clearTimeout(timer);
  }, [preview, printRequested]);

  const printQuotation = () => {
    setPrintRequested(true);
    setPreview(true);
  };

  const updateLine = (id: number, changes: Partial<QuoteLine>) => {
    setLines(current => current.map(line => line.id === id ? { ...line, ...changes } : line));
  };

  const totals = useMemo(() => {
    const values = lines.map(line => lineValues(line, unitsByCode));

    const subtotal = values.reduce((sum, line) => sum.plus(line.gross), ZERO);
    const lineDiscount = values.reduce((sum, line) => sum.plus(line.discount), ZERO);
    const beforeDocumentDiscount = values.reduce(
      (sum, line) => sum.plus(line.taxable),
      ZERO,
    );

    const requestedDiscount = decimalValue(documentDiscount);
    const calculatedDiscount = documentDiscountType === "PERCENT"
      ? beforeDocumentDiscount.mul(requestedDiscount).div(100)
      : requestedDiscount;

    const docDiscount = QuoteDecimal.min(beforeDocumentDiscount, calculatedDiscount);
    const discountFactor = beforeDocumentDiscount.isPositive()
      ? beforeDocumentDiscount.minus(docDiscount).div(beforeDocumentDiscount)
      : ZERO;

    const taxable = beforeDocumentDiscount.minus(docDiscount);
    const cgst = values.reduce(
      (sum, line) => sum.plus(line.tax.div(2).mul(discountFactor)),
      ZERO,
    );
    const sgst = cgst;

    return {
      values,
      subtotal,
      lineDiscount,
      docDiscount,
      taxable,
      cgst,
      sgst,
      grandTotal: taxable.plus(cgst).plus(sgst),
    };
  }, [lines, documentDiscount, documentDiscountType, unitsQuery.data]);

  const addLine = () =>
    setLines(current => [...current, newLine(Math.max(0, ...current.map(line => line.id)) + 1)]);

  const removeLine = (id: number) =>
    setLines(current => current.length > 1 ? current.filter(line => line.id !== id) : current);

  const companyAddress = [
    company?.addressLine1,
    company?.addressLine2,
    company?.city,
    company?.state,
    company?.pinCode,
  ].filter(Boolean).join(", ");

  const dateLabel = (value: string) =>
    value ? new Date(`${value}T00:00:00`).toLocaleDateString("en-IN") : "—";

  if (companyQuery.isLoading) {
    return <div className="loading-box">Loading company profile…</div>;
  }

  if (companyQuery.isError || !company) {
    return <Panel><div className="form-error">Unable to load the active company profile. Please check Company Settings and try again.</div></Panel>;
  }

  if (unitsQuery.isLoading) {
    return <div className="loading-box">Loading company units…</div>;
  }

  if (unitsQuery.isError || activeUnits.length === 0) {
    return (
      <Panel>
        <div className="form-error">
          Unable to load active company units. Check the Unit Master and your units.view permission.
        </div>
      </Panel>
    );
  }

  return (
    <div className="quotation-workspace">
      <PageHeading
        eyebrow="SALES"
        title="Sales quotation"
        description="Prepare a customer quotation with flexible measurements, discounts and GST."
        action={
          <div className="quotation-toolbar">
            <Button type="button" onClick={() => setPreview(value => !value)}>
              {preview ? "Edit quotation" : "Preview A4"}
            </Button>
            <Button type="button" variant="primary" onClick={printQuotation}>
              <Printer size={16} /> Print
            </Button>
          </div>
        }
      />

      {!preview ? (
        <>
          <Panel className="quotation-panel">
            <div className="quotation-section-heading">
              <div><span>01</span><div><h2>Quotation details</h2><p>Document identity and validity</p></div></div>
            </div>
            <div className="quotation-form-grid">
              <label className="form-field">Quotation number<input value={quotationNo} onChange={e => setQuotationNo(e.target.value)} /></label>
              <label className="form-field">Quotation date<input type="date" value={quotationDate} onChange={e => setQuotationDate(e.target.value)} /></label>
              <label className="form-field">Valid until<input type="date" value={validUntil} onChange={e => setValidUntil(e.target.value)} /></label>
              <label className="form-field">Vendor / reference code<input value={vendorCode} onChange={e => setVendorCode(e.target.value)} /></label>
              <label className="form-field">Contact person<input value={contactPerson} onChange={e => setContactPerson(e.target.value)} /></label>
            </div>
          </Panel>

          <Panel className="quotation-panel">
            <div className="quotation-section-heading">
              <div><span>02</span><div><h2>Customer and address</h2><p>Customer identity, billing and delivery information</p></div></div>
            </div>
            <div className="quotation-form-grid">
              <label className="form-field">Customer / business name<input value={customerName} onChange={e => setCustomerName(e.target.value)} placeholder="Customer name" /></label>
              <label className="form-field">Customer GSTIN<input value={customerGstin} onChange={e => setCustomerGstin(e.target.value.toUpperCase())} /></label>
              <label className="form-field">Phone<input value={customerPhone} onChange={e => setCustomerPhone(e.target.value)} /></label>
              <label className="form-field">Email<input type="email" value={customerEmail} onChange={e => setCustomerEmail(e.target.value)} /></label>
              <label className="form-field quotation-full">Billing address<textarea rows={3} value={billingAddress} onChange={e => setBillingAddress(e.target.value)} /></label>
              <label className="quotation-check quotation-full">
                <input type="checkbox" checked={sameAddress} onChange={e => { setSameAddress(e.target.checked); if (e.target.checked) setShippingAddress(billingAddress); }} />
                Shipping address same as billing address
              </label>
              <label className="form-field quotation-full">Shipping address<textarea rows={3} value={sameAddress ? billingAddress : shippingAddress} disabled={sameAddress} onChange={e => setShippingAddress(e.target.value)} /></label>
            </div>
          </Panel>

          <Panel className="quotation-panel">
            <div className="quotation-section-heading">
              <div><span>03</span><div><h2>Quotation items</h2><p>Different measurement types can be used in the same quotation</p></div></div>
              <Button type="button" onClick={addLine}><Plus size={16} /> Add line</Button>
            </div>

            {lines.map((line, index) => {
              const value = lineValues(line, unitsByCode);
              return (
                <div className="quotation-line-editor" key={line.id}>
                  <div className="quotation-line-title">
                    <b>Item {index + 1}</b>
                    <button type="button" className="quotation-remove" onClick={() => removeLine(line.id)} aria-label={`Remove item ${index + 1}`}><Trash2 size={16} /></button>
                  </div>
                  <div className="quotation-form-grid">
                    <label className="form-field quotation-full">Description<input value={line.description} onChange={e => updateLine(line.id, { description: e.target.value })} placeholder="Enter item or service description" /></label>
                    <label className="form-field">HSN / SAC<input value={line.hsn} onChange={e => updateLine(line.id, { hsn: e.target.value })} /></label>
                    <label className="form-field">Measurement type
                      <select
                        value={line.measurement}
                        onChange={e => {
                          const measurement = e.target.value as Measurement;
                          updateLine(line.id, {
                            measurement,
                            unit: defaultUnitForMeasurement(measurement),
                          });
                        }}
                      >
                        <option value="PIECES">Pieces</option><option value="AREA">Area</option><option value="LENGTH">Length</option><option value="WEIGHT">Weight</option><option value="SERVICE">Service</option><option value="CUSTOM">Custom</option>
                      </select>
                    </label>
                    {line.measurement === "AREA" && <>
                      <label className="form-field">Width<input type="number" min="0" step="any" value={line.width} onChange={e => updateLine(line.id, { width: e.target.value })} /></label>
                      <label className="form-field">Height<input type="number" min="0" step="any" value={line.height} onChange={e => updateLine(line.id, { height: e.target.value })} /></label>
                      <label className="form-field">Dimension unit
                        <select
                          value={line.dimensionUnit}
                          onChange={e => updateLine(line.id, { dimensionUnit: e.target.value })}
                        >
                          {unitsForCategory("LENGTH").map(unit => (
                            <option key={unit.id} value={unit.code}>{unit.code} — {unit.name}</option>
                          ))}
                        </select>
                      </label>
                    </>}
                    {line.measurement === "LENGTH" && <>
                      <label className="form-field">Length
                        <input type="number" min="0" step="any" value={line.length} onChange={e => updateLine(line.id, { length: e.target.value })} />
                      </label>
                      <label className="form-field">Dimension unit
                        <select value={line.dimensionUnit} onChange={e => updateLine(line.id, { dimensionUnit: e.target.value })}>
                          {unitsForCategory("LENGTH").map(unit => (
                            <option key={unit.id} value={unit.code}>{unit.code} — {unit.name}</option>
                          ))}
                        </select>
                      </label>
                    </>}
                    <label className="form-field">Quantity<input type="number" min="0" step="any" value={line.quantity} onChange={e => updateLine(line.id, { quantity: e.target.value })} /></label>
                    <label className="form-field">Billing unit
                      <select
                        value={line.unit}
                        onChange={e => updateLine(line.id, { unit: e.target.value })}
                      >
                        {unitsForCategory(UNIT_CATEGORY_BY_MEASUREMENT[line.measurement]).map(unit => (
                          <option key={unit.id} value={unit.code}>{unit.code} — {unit.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="form-field">Rate<input type="number" min="0" step="any" value={line.rate} onChange={e => updateLine(line.id, { rate: e.target.value })} /></label>
                    <label className="form-field">Line discount (₹)<input type="number" min="0" step="any" value={line.discount} onChange={e => updateLine(line.id, { discount: e.target.value })} /></label>
                    <label className="form-field">GST rate (%)<input type="number" min="0" max="100" step="any" value={line.gstRate} onChange={e => updateLine(line.id, { gstRate: e.target.value })} /></label>
                  </div>
                  <div className="quotation-line-total">
                    <span>Calculated quantity: <b>{formatUnitQuantity(value.measuredQuantity, unitsByCode.get(line.unit)?.decimalPlaces ?? 3)} {unitsByCode.get(line.unit)?.symbol ?? line.unit}</b></span>
                    <span>Taxable: <b>{money(value.taxable)}</b></span>
                    <span>Line total incl. GST: <b>{money(value.total)}</b></span>
                  </div>
                </div>
              );
            })}
          </Panel>

          <Panel className="quotation-panel">
            <div className="quotation-section-heading">
              <div><span>04</span><div><h2>Discount and remarks</h2><p>Document-level adjustment and customer notes</p></div></div>
            </div>
            <div className="quotation-form-grid">
              <label className="form-field">Document discount type<select value={documentDiscountType} onChange={e => setDocumentDiscountType(e.target.value as "AMOUNT" | "PERCENT")}><option value="AMOUNT">Fixed amount (₹)</option><option value="PERCENT">Percentage (%)</option></select></label>
              <label className="form-field">Document discount<input type="number" min="0" step="any" value={documentDiscount} onChange={e => setDocumentDiscount(e.target.value)} /></label>
              <label className="form-field quotation-full">Remarks / terms<textarea rows={3} value={remarks} onChange={e => setRemarks(e.target.value)} placeholder="Enter quotation remarks and terms" /></label>
            </div>
            <div className="quotation-totals-preview">
              <div><span>Subtotal</span><b>{money(totals.subtotal)}</b></div>
              <div><span>Line discounts</span><b>− {money(totals.lineDiscount)}</b></div>
              <div><span>Document discount</span><b>− {money(totals.docDiscount)}</b></div>
              <div><span>Taxable amount</span><b>{money(totals.taxable)}</b></div>
              <div><span>CGST</span><b>{money(totals.cgst)}</b></div>
              <div><span>SGST</span><b>{money(totals.sgst)}</b></div>
              <div className="grand"><span>Grand total</span><b>{money(totals.grandTotal)}</b></div>
            </div>
          </Panel>

          <div className="quotation-bottom-actions">
            <Button type="button" onClick={() => setPreview(true)}>Review A4 quotation</Button>
            <Button type="button" variant="primary" onClick={printQuotation}><Printer size={16} /> Print preview</Button>
          </div>
        </>
      ) : (
        <div className="quotation-preview">
          <div className="quotation-paper">
            <header className="quote-company-header">
              {company.logoUrl && <img src={company.logoUrl} alt={`${company.name} logo`} />}
              <div><h1>{company.name}</h1><p>{company.legalName}</p><p>{companyAddress}</p><p>{company.phone} {company.email && ` | ${company.email}`}</p><p>GSTIN: {company.gstin || "—"} {company.pan && ` | PAN: ${company.pan}`}</p></div>
              <div className="quote-title"><h2>QUOTATION</h2><p className="quote-status">DRAFT</p></div>
            </header>

            <div className="quote-meta-grid">
              <div><b>Quotation No.</b><span>{quotationNo || "DRAFT"}</span></div>
              <div><b>Date</b><span>{dateLabel(quotationDate)}</span></div>
              <div><b>Valid Until</b><span>{dateLabel(validUntil)}</span></div>
              <div><b>Vendor Code</b><span>{vendorCode || "—"}</span></div>
              <div><b>Contact Person</b><span>{contactPerson || "—"}</span></div>
              <div><b>Phone</b><span>{customerPhone || "—"}</span></div>
              <div><b>Email</b><span>{customerEmail || "—"}</span></div>
            </div>

            <div className="quote-address-grid">
              <div><h3>To / Billing Address</h3><b>{customerName || "Customer name"}</b><p>{billingAddress || "Billing address"}</p><p>GSTIN: {customerGstin || "—"}</p></div>
              <div><h3>Shipping To / Party Details</h3><b>{customerName || "Customer name"}</b><p>{sameAddress ? billingAddress || "Billing address" : shippingAddress || "Shipping address"}</p><p>Phone: {customerPhone || "—"}</p></div>
            </div>

            <table className="quote-print-table">
              <thead><tr><th>S.No</th><th>Description of Services</th><th>Width</th><th>Height</th><th>Qty</th><th>Unit</th><th>Rate</th><th>Amount</th></tr></thead>
              <tbody>{lines.map((line, index) => {
                const value = lineValues(line, unitsByCode);
                return <tr key={line.id}><td>{index + 1}</td><td>{line.description || "—"}<small>HSN/SAC: {line.hsn || "—"}</small></td><td>{line.width || "—"}</td><td>{line.height || "—"}</td><td>{formatUnitQuantity(value.measuredQuantity, unitsByCode.get(line.unit)?.decimalPlaces ?? 3)}</td><td>{unitsByCode.get(line.unit)?.symbol ?? line.unit}</td><td>{money(decimalValue(line.rate))}</td><td>{money(value.taxable)}</td></tr>;
              })}</tbody>
            </table>

            <div className="quote-summary">
              <div><span>Total</span><b>{money(totals.subtotal)}</b></div>
              <div><span>Discount</span><b>{money(totals.lineDiscount.plus(totals.docDiscount))}</b></div>
              <div><span>Final taxable total</span><b>{money(totals.taxable)}</b></div>
              <div><span>CGST</span><b>{money(totals.cgst)}</b></div>
              <div><span>SGST</span><b>{money(totals.sgst)}</b></div>
              <div className="grand"><span>Grand Total</span><b>{money(totals.grandTotal)}</b></div>
            </div>

            <div className="quote-words"><b>Amount in words:</b> {amountInWords(totals.grandTotal)}</div>
            <div className="quote-bank">
              <h3>Bank Details</h3>
              <p>{company.bankName || "—"} | Account Name: {company.bankAccountName || "—"}</p>
              <p>Account No.: {company.bankAccountNumber || "—"} | IFSC: {company.bankIfsc || "—"}</p>
            </div>
            <p className="quote-certification">We hereby confirm that the above quotation is prepared based on the details and specifications shared by the customer.</p>
            <div className="quote-page-footer">For {company.name}</div>
          </div>
        </div>
      )}
    </div>
  );
}
