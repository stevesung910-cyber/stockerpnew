import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, EmptyState, PageHeading, Panel } from "../components/ui";
import { useSession } from "../features/auth/AuthGuard";
import { api, apiUrl } from "../services/api";

const titles = {
  SALES_ENQUIRY: "Sales enquiries", SALES_QUOTATION: "Sales quotations", SALES_ORDER: "Sales orders",
  PURCHASE_INDENT: "Purchase indents", PURCHASE_ENQUIRY: "Purchase enquiries", PURCHASE_ORDER: "Purchase orders"
};
type Master = { id: string; code: string; name: string };
type Line = { itemId: string; quantity: string; unitPrice: string };
type Document = { id: string; number: string; status: string; effectiveDate: string; total: string; currency: string;
  remarks?: string; sourceId?: string; lines: Array<Line & { id: string; amount: string; item?: { name: string; batchTracked: boolean; serialTracked: boolean } }> };
const blankLine = (): Line => ({ itemId: "", quantity: "", unitPrice: "0" });

export function TradePlanning() {
  const { kind = "" } = useParams();
  const session = useSession();
  const company = session.data?.companies.find(entry => entry.id === session.data?.activeCompanyId);
  if (!company || !Object.hasOwn(titles, kind)) return <EmptyState title="Workspace unavailable" description="Select a commercial document type." />;
  return <Workspace key={company.id + kind} companyId={company.id} permissions={company.permissions} kind={kind as keyof typeof titles} />;
}

function Workspace({ companyId, permissions, kind }: { companyId: string; permissions: string[]; kind: keyof typeof titles }) {
  const sales = kind.startsWith("SALES");
  const module = sales ? "sales" : "purchase";
  const can = (action: string) => permissions.includes(module + "." + action);
  const needsParty = kind !== "PURCHASE_INDENT";
  const path = "/trade/" + kind;
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [detailId, setDetailId] = useState("");
  const [partyId, setParty] = useState("");
  const [sourceId, setSource] = useState("");
  const [remarks, setRemarks] = useState("");
  const [effectiveDate, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [lines, setLines] = useState([blankLine()]);
  const list = useQuery({
    queryKey: ["trade", companyId, kind, page, search],
    queryFn: () => api<{ rows: Document[]; total: number }>(path + "?" + new URLSearchParams({ page: String(page), search })),
    enabled: can("view")
  });
  const [itemSearch, setItemSearch] = useState("");
  const [partySearch, setPartySearch] = useState("");
  const options = useQuery({
    queryKey: ["trade-masters", companyId, kind, itemSearch, partySearch], enabled: can("create"),
    queryFn: () => api<{ items: Master[]; parties: Master[] }>(path + "/options?" + new URLSearchParams({ item: itemSearch, party: partySearch }))
  });
  const [known, setKnown] = useState<Record<string, Master>>({});
  const selectedItems = lines.map(line => known[line.itemId]).filter(Boolean);
  const items = [...new Map([...(options.data?.items ?? []), ...selectedItems].map(item => [item.id, item])).values()];
  const parties = [...new Map([...(options.data?.parties ?? []), ...(known[partyId] ? [known[partyId]] : [])].map(party => [party.id, party])).values()];
  const rememberOption = (id: string, choices: Master[]) => {
    const choice = choices.find(row => row.id === id);
    if (choice) setKnown(current => ({ ...current, [id]: choice }));
  };
  const write = (suffix: string, body?: unknown) => api(path + suffix, {
    method: "POST", headers: { "X-Trade-Company": companyId }, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["trade", companyId] });
  const create = useMutation({
    mutationFn: () => write("", { effectiveDate, partyId: partyId || undefined, sourceId: sourceId || undefined, remarks, lines }),
    onSuccess: () => { setLines([blankLine()]); setSource(""); setRemarks(""); setPage(1); refresh(); }
  });
  const update = useMutation({
    mutationFn: ({ document, action }: { document: Document; action: string }) => write("/" + document.id + "/" + action),
    onSuccess: refresh
  });
  const updateLine = (index: number, fields: Partial<Line>) => setLines(current =>
    current.map((line, i) => i === index ? { ...line, ...fields } : line));
  const detail = list.data?.rows.find(row => row.id === detailId);

  return <>
    <PageHeading title={titles[kind]} description="Prepare and approve commercial planning documents." />
    {can("create") && <Panel className="form-panel">
      <h2>Create draft</h2>
      <form className="inventory-doc-form" onSubmit={event => { event.preventDefault(); create.mutate(); }}>
        <label className="form-field">Document date<input type="date" value={effectiveDate} required onChange={event => setDate(event.target.value)} /></label>
        {needsParty && <label className="form-field">Find {sales ? "customer" : "supplier"}
          <input value={partySearch} onChange={event => setPartySearch(event.target.value)} />
        </label>}
        {needsParty && <label className="form-field">{sales ? "Customer" : "Supplier"}
          <select aria-label={sales ? "Customer" : "Supplier"} required value={partyId} onChange={event => { rememberOption(event.target.value, parties); setParty(event.target.value); }}>
            <option value="">Select party</option>
            {parties.map(party => <option key={party.id} value={party.id}>{party.code} · {party.name}</option>)}
          </select>
        </label>}
        {!["SALES_ENQUIRY", "PURCHASE_INDENT"].includes(kind) && <label className="form-field">Approved source document ID
          <input value={sourceId} onChange={event => setSource(event.target.value)} />
        </label>}
        <label className="form-field">Remarks<input maxLength={1000} value={remarks} onChange={event => setRemarks(event.target.value)} /></label>
        <label className="form-field">Find item<input value={itemSearch} onChange={event => setItemSearch(event.target.value)} /></label>
        {lines.map((line, index) => <fieldset key={index} className="inventory-doc-form">
          <legend>Line {index + 1}</legend>
          <label className="form-field">Item<select aria-label="Item" required value={line.itemId} onChange={event => { rememberOption(event.target.value, items); updateLine(index, { itemId: event.target.value }); }}>
            <option value="">Select item</option>
            {items.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
          </select></label>
          <label className="form-field">Quantity<input required type="number" min="0.000001" step="0.000001" value={line.quantity} onChange={event => updateLine(index, { quantity: event.target.value })} /></label>
          <label className="form-field">Base-unit price<input required type="number" min="0" step="0.00000001" value={line.unitPrice} onChange={event => updateLine(index, { unitPrice: event.target.value })} /></label>
          {lines.length > 1 && <Button type="button" onClick={() => setLines(lines.filter((_, i) => i !== index))}>Remove line</Button>}
        </fieldset>)}
        <Button type="button" disabled={lines.length >= 200} onClick={() => setLines([...lines, blankLine()])}>Add line</Button>
        <Button variant="primary" disabled={create.isPending || options.isLoading}>Save draft</Button>
      </form>
      {(create.error || options.error) && <p className="form-error">{(create.error || options.error)?.message}</p>}
    </Panel>}
    <Panel className="table-panel">
      <label className="form-field">Search document number<input value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></label>
      {list.isLoading ? <p>Loading documents…</p> : list.error ? <p className="form-error">{list.error.message}</p> :
        !list.data?.rows.length ? <EmptyState title="No documents" description="Commercial documents will appear here." /> :
        <div className="responsive-table-wrap"><table className="erp-table">
          <thead><tr><th>Number</th><th>Date</th><th>Status</th><th>Subtotal</th><th>Actions</th></tr></thead>
          <tbody>{list.data.rows.map(document => <tr key={document.id}>
            <td>{document.number}</td><td>{document.effectiveDate.slice(0, 10)}</td>
            <td>{document.status}</td><td>{document.currency} {document.total}</td>
            <td><Button onClick={() => setDetailId(document.id)}>Details</Button>
              {[["submit", "edit", "DRAFT"], ["approve", "approve", "SUBMITTED"], ["cancel", "cancel", "DRAFT"], ["cancel", "cancel", "SUBMITTED"]]
                .filter(([, permission, status]) => can(permission) && document.status === status)
                .map(([action]) => <Button key={action} disabled={update.isPending} onClick={() => {
                  if (window.confirm(action + " " + document.number + "?")) update.mutate({ document, action });
                }}>{action[0].toUpperCase() + action.slice(1)}</Button>)}
            </td>
          </tr>)}</tbody>
        </table></div>}
      {update.error && <p className="form-error">{update.error.message}</p>}
      <Button disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
      <Button disabled={page * 25 >= (list.data?.total ?? 0)} onClick={() => setPage(page + 1)}>Next</Button>
    </Panel>
    {detail && <Panel>
      <h2>{detail.number}</h2>
      <p>Document ID {detail.id}</p>
      {kind === "SALES_QUOTATION" && detail.status === "APPROVED" && can("create") &&
        <Button onClick={() => { setSource(detail.id); window.scrollTo({ top: 0, behavior: "smooth" }); }}>Use as revision source</Button>}
      {detail.sourceId && <p>Source ID {detail.sourceId}</p>}
      {detail.remarks && <p>{detail.remarks}</p>}
      <ul>{detail.lines.map(line => <li key={line.id}>{line.item?.name ?? line.itemId} · {line.quantity} × {line.unitPrice} · {line.amount}</li>)}</ul>
      {["SALES_ORDER", "PURCHASE_ORDER"].includes(kind) && detail.status === "APPROVED" &&
        <OrderFulfillment key={detail.id} order={detail} companyId={companyId} path={path} sales={sales}
          canPost={can("approve") && permissions.includes("inventory.approve") &&
            permissions.includes(sales ? "inventory.issue" : "inventory.receive")} />}
      <Button onClick={() => setDetailId("")}>Close</Button>
    </Panel>}
  </>;
}

type Fulfillment = { id: string; stockDocument: { status: string; documentNumber: string }; lines: { orderLineId: string; quantity: string }[] };
type FulfillmentLine = { orderLineId: string; locationId: string; quantity: string; batchNumber: string; serialNumber: string; manufacturedOn: string; expiresOn: string };
const blankFulfillmentLine = (): FulfillmentLine => ({ orderLineId: "", locationId: "", quantity: "", batchNumber: "", serialNumber: "", manufacturedOn: "", expiresOn: "" });

function OrderFulfillment({ companyId, path, order, canPost, sales }: {
  companyId: string; path: string; order: Document; canPost: boolean; sales: boolean;
}) {
  const qc = useQueryClient();
  const [effectiveDate, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [financialYearId, setYear] = useState("");
  const [warehouseId, setWarehouse] = useState("");
  const [lines, setLines] = useState([blankFulfillmentLine()]);
  const keyName = JSON.stringify(["trade-fulfillment", companyId, order.id]);
  type Pending = { key: string; body: string };
  const [pending, setPending] = useState<Pending | null>(() => JSON.parse(sessionStorage.getItem(keyName) ?? "null") as Pending | null);
  const orderPath = path + "/" + order.id;
  const history = useQuery({
    queryKey: ["trade", companyId, order.id, "fulfillments"],
    queryFn: () => api<{ order: { fulfillments: Fulfillment[] } }>(orderPath + "/fulfillments")
  });
  const years = useQuery({
    queryKey: ["trade-fulfillment-years", companyId], enabled: canPost,
    queryFn: () => api<{ financialYears: { id: string; code: string; status: string }[] }>("/financial-years")
  });
  const warehouses = useQuery({
    queryKey: ["trade-fulfillment-warehouses", companyId], enabled: canPost,
    queryFn: () => api<{ warehouses: (Master & { active: boolean })[] }>("/warehouses")
  });
  const locations = useQuery({
    queryKey: ["trade-fulfillment-locations", companyId, warehouseId], enabled: canPost && !!warehouseId,
    queryFn: () => api<{ locations: (Master & { active: boolean; type: string })[] }>("/warehouses/" + warehouseId + "/locations")
  });
  const remember = (next: Pending | null) => {
    if (next) sessionStorage.setItem(keyName, JSON.stringify(next));
    else sessionStorage.removeItem(keyName);
    setPending(next);
  };
  const post = useMutation({
    mutationFn: () => {
      const operation = pending ?? { key: crypto.randomUUID(), body: JSON.stringify({
        effectiveDate, financialYearId, lines: lines.map(line => Object.fromEntries(Object.entries(line).filter(([, value]) => value)))
      }) };
      remember(operation);
      return api(orderPath + "/fulfill", { method: "POST", headers: { "X-Trade-Company": companyId, "Idempotency-Key": operation.key },
        body: operation.body, signal: AbortSignal.timeout(35000) });
    },
    onSuccess: () => {
      remember(null);
      setLines([blankFulfillmentLine()]);
      void qc.invalidateQueries({ queryKey: ["trade", companyId] });
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: error => {
      if ("status" in error && [400, 404, 409].includes(Number(error.status))) remember(null);
    }
  });
  const patch = (i: number, fields: Partial<FulfillmentLine>) => setLines(previous => previous.map((line, index) => index === i ? { ...line, ...fields } : line));
  const title = sales ? "Delivery" : "Goods receipt";
  return <section>
    <h3>{title} history</h3>
    {history.isLoading && <p>Loading…</p>}
    {history.error && <p className="form-error">{history.error.message}</p>}
    {history.data && (history.data.order.fulfillments.length ?
      <ul>{history.data.order.fulfillments.map(entry => <li key={entry.id}>
        {entry.stockDocument.documentNumber} · {entry.stockDocument.status}
        {sales && <> · <a target="_blank" rel="noopener" href={apiUrl(orderPath + "/fulfillments/" + entry.id + "/delivery-note?format=html")}>Delivery note</a>
          {" · "}<a target="_blank" rel="noopener" href={apiUrl(orderPath + "/fulfillments/" + entry.id + "/delivery-challan?format=html")}>Delivery challan</a></>}
        {entry.lines.map((line, i) => <span key={i}> · {order.lines.find(item => item.id === line.orderLineId)?.item?.name} {line.quantity}</span>)}
      </li>)}</ul> : <p>No posted fulfillment.</p>)}
    {canPost && (pending ? <Button disabled={post.isPending} onClick={() => post.mutate()}>Retry the same posting</Button> :
      <form className="inventory-doc-form" onSubmit={event => {
        event.preventDefault();
        if (window.confirm("Post " + title.toLowerCase() + "?")) post.mutate();
      }}>
        <label className="form-field">Financial year<select aria-label="Fulfillment financial year" required value={financialYearId} onChange={event => setYear(event.target.value)}>
          <option value="">Select period</option>{years.data?.financialYears.filter(row => row.status === "OPEN").map(row => <option key={row.id} value={row.id}>{row.code}</option>)}
        </select></label>
        <label className="form-field">Movement date<input type="date" required value={effectiveDate} onChange={event => setDate(event.target.value)} /></label>
        <label className="form-field">Warehouse<select aria-label="Fulfillment warehouse" required value={warehouseId} onChange={event => {
          setWarehouse(event.target.value); setLines(previous => previous.map(line => ({ ...line, locationId: "" })));
        }}>
          <option value="">Select warehouse</option>{warehouses.data?.warehouses.filter(row => row.active).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>
        {lines.map((line, i) => {
          const source = order.lines.find(row => row.id === line.orderLineId);
          return <fieldset className="inventory-doc-form" key={i}>
            <legend>Movement line {i + 1}</legend>
            <label className="form-field">Order line<select aria-label="Order line" required value={line.orderLineId} onChange={event => patch(i, {
              orderLineId: event.target.value, batchNumber: "", serialNumber: "", manufacturedOn: "", expiresOn: ""
            })}>
              <option value="">Select order line</option>{order.lines.map((row, index) => <option key={row.id} value={row.id}>{index + 1} · {row.item?.name} ({row.quantity} ordered)</option>)}
            </select></label>
            <label className="form-field">Location<select aria-label="Fulfillment location" required value={line.locationId} onChange={event => patch(i, { locationId: event.target.value })}>
              <option value="">Select location</option>{locations.data?.locations.filter(row => row.active && ["WAREHOUSE", "BIN"].includes(row.type)).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select></label>
            <label className="form-field">Fulfillment quantity<input required type="number" min="0.000001" step="0.000001" value={line.quantity} onChange={event => patch(i, { quantity: event.target.value })} /></label>
            {source?.item?.batchTracked && <label className="form-field">Batch<input required value={line.batchNumber} onChange={event => patch(i, { batchNumber: event.target.value })} /></label>}
            {source?.item?.serialTracked && <label className="form-field">Serial<input required value={line.serialNumber} onChange={event => patch(i, { serialNumber: event.target.value })} /></label>}
            {!sales && source?.item?.batchTracked && <>
              <label className="form-field">Manufactured on<input type="date" value={line.manufacturedOn} onChange={event => patch(i, { manufacturedOn: event.target.value })} /></label>
              <label className="form-field">Expires on<input type="date" value={line.expiresOn} onChange={event => patch(i, { expiresOn: event.target.value })} /></label>
            </>}
            {lines.length > 1 && <Button type="button" onClick={() => setLines(previous => previous.filter((_, index) => i !== index))}>Remove movement line</Button>}
          </fieldset>;
        })}
        <Button type="button" disabled={lines.length >= 200} onClick={() => setLines(previous => [...previous, blankFulfillmentLine()])}>Add movement line</Button>
        <Button variant="primary" disabled={post.isPending}>Post {title.toLowerCase()}</Button>
      </form>)}
    {(post.error || years.error || warehouses.error || locations.error) &&
      <p className="form-error">{(post.error || years.error || warehouses.error || locations.error)?.message}</p>}
  </section>;
}
