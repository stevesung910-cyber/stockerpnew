import { stockMovementKinds } from "@stockerp/shared";
import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, send, type ApiError } from "../services/api";
import { Button, EmptyState, PageHeading, Panel, StatusBadge } from "../components/ui";
import { useSession } from "../features/auth/AuthGuard";

type Row = Record<string, unknown>;
type Collection = { rows?: Row[]; items?: Row[]; units?: Row[]; financialYears?: Row[]; warehouses?: Row[]; locations?: Row[]; documents?: Row[]; balances?: Row[]; entries?: Row[]; configurations?: Row[]; hsnCodes?: Row[]; conversions?: Row[]; total?: number };
type Field = { name: string; label: string; type?: string; options?: Array<{ value: string; label: string }> };

const conditionOptions = [
  { value:"AVAILABLE", label:"Available" }, { value:"DAMAGED", label:"Damaged" }, { value:"REJECTED", label:"Rejected" }
];
const masterConfig: Record<string, { title: string; endpoint: string; permission: string; fields: Field[] }> = {
  items: { title: "Items", endpoint: "/items", permission: "items.manage", fields: [{name:"code",label:"Item code"},{name:"name",label:"Item name"},{name:"description",label:"Description"},{name:"categoryId",label:"Category"},{name:"hsnCodeId",label:"HSN code"},{name:"taxConfigurationId",label:"Tax configuration"},{name:"baseUnitId",label:"Base unit"},{name:"reorderLevel",label:"Reorder level",type:"number"}] },
  categories: { title: "Item categories", endpoint: "/item-categories", permission: "categories.create", fields: [{name:"code",label:"Category code"},{name:"name",label:"Category name"},{name:"description",label:"Description"}] },
  units: { title: "Units", endpoint: "/units", permission: "units.create", fields: [{name:"code",label:"Unit code"},{name:"name",label:"Unit name"},{name:"symbol",label:"Symbol"}] },
  suppliers: { title: "Suppliers", endpoint: "/suppliers", permission: "suppliers.create", fields: [{name:"code",label:"Supplier code"},{name:"name",label:"Supplier name"},{name:"gstin",label:"GSTIN"},{name:"pan",label:"PAN"},{name:"state",label:"State"}] },
  customers: { title: "Customers", endpoint: "/customers", permission: "customers.create", fields: [{name:"code",label:"Customer code"},{name:"name",label:"Customer name"},{name:"gstin",label:"GSTIN"},{name:"pan",label:"PAN"},{name:"state",label:"State"}] },
  warehouses: { title: "Warehouses", endpoint: "/warehouses", permission: "warehouses.create", fields: [{name:"code",label:"Warehouse code"},{name:"name",label:"Warehouse name"},{name:"stockCondition",label:"Stock condition",options:conditionOptions}] },
  "hsn-tax": { title: "HSN and Tax", endpoint: "/hsn-codes", permission: "taxes.manage", fields: [{name:"code",label:"HSN code"},{name:"description",label:"Description"},{name:"effectiveFrom",label:"Effective from",type:"date"}] },
};
const stockConfig: Record<string, { title: string; endpoint: string; type?: keyof typeof stockMovementKinds; physicalCount?: boolean }> = {
  "opening-stock": {title:"Opening Stock",endpoint:"/stock-documents",type:"OPENING"},
  "purchase-receipt": {title:"Stock Inward",endpoint:"/stock-documents",type:"RECEIPT"},
  "sales-issue": {title:"Stock Outward",endpoint:"/stock-documents",type:"ISSUE"},
  "stock-transfer": {title:"Stock Transfer",endpoint:"/stock-documents",type:"TRANSFER"},
  "stock-adjustment": {title:"Stock Adjustment",endpoint:"/stock-documents",type:"ADJUSTMENT"},
  "physical-stock-verification": {title:"Physical Stock Verification",endpoint:"/stock-documents",type:"ADJUSTMENT",physicalCount:true},
  "stock-valuation": {title:"Stock Valuation",endpoint:"/inventory/ledger"},
  "stock-overview": {title:"Stock Overview",endpoint:"/inventory/balances"},
  "batch-management": {title:"Batch Management",endpoint:"/inventory/batches"},
  "serial-management": {title:"Serial Number Management",endpoint:"/inventory/serials"},
  expiry: {title:"Expiry Report",endpoint:"/inventory/expiry"},
  "reorder-management": {title:"Reorder Management",endpoint:"/inventory/reorder"},
  "stock-ledger": {title:"Stock Ledger",endpoint:"/inventory/ledger"},
  "stock-balances": {title:"Stock Balances",endpoint:"/inventory/balances"},
  reconciliation: {title:"Reconciliation",endpoint:"/inventory/reconciliation"},
};
const unwrap = (value: Collection) => value.rows ?? value.items ?? value.units ?? value.financialYears ?? value.warehouses ?? value.locations ?? value.documents ?? value.balances ?? value.entries ?? value.hsnCodes ?? value.configurations ?? value.conversions ?? [];
const format = (v: unknown) => typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—");

export function InventoryPages() {
  const { pathname, search } = useLocation(); const queryClient = useQueryClient();
  const session=useSession();
  const tenantKey = JSON.stringify([session.data?.user.id, session.data?.activeCompanyId]);
  const page = pathname.split("/").filter(Boolean).at(-1) ?? "items";
  if (pathname === "/financial-years") return <FinancialYears key={tenantKey}/>;
  if (pathname === "/reports") return <ReportHome key={tenantKey} companyId={session.data?.activeCompanyId}/>;
  if (page === "stock-documents") return <StockDocumentsPage key={tenantKey + search}/>;
  if (["racks","shelves","bins"].includes(page)) return <LocationLevelPage key={tenantKey + page} level={page.toUpperCase() as "RACK"|"SHELF"|"BIN"}/>;
  const master = masterConfig[page]; if (master) return <MasterPage key={tenantKey + page} pageKey={page} config={master} />;
  const stock = stockConfig[page];
  if (stock) {
    const props = {
      config: stock, queryClient, userId: session.data?.user.id, companyId: session.data?.activeCompanyId,
      canApprove: Boolean(session.data?.companies.find(company=>company.id===session.data?.activeCompanyId)?.permissions.includes("inventory.approve"))
    };
    if (!stock.type && page !== "reconciliation") return <InventoryActivity
      key={tenantKey + page + search} config={stock} companyId={props.companyId} valuation={page==="stock-valuation"}
      canEditReorder={Boolean(session.data?.companies.find(c=>c.id===props.companyId)?.permissions.includes("items.manage"))}
      canSetValuation={Boolean(session.data?.companies.find(c=>c.id===props.companyId)?.permissions.includes("company.edit"))}/>;
    const draftId = new URLSearchParams(search).get("draft");
    if (stock.type && draftId) return <DraftStockPage key={tenantKey + page + draftId} id={draftId} {...props}/>;
    return <StockPage key={tenantKey + page} {...props}/>;
  }
  return <PageHeading title="Inventory" description="Choose a stock or master-data workspace from the navigation."/>;
}

function MasterPage({pageKey,config}:{pageKey:string;config:(typeof masterConfig)[string]}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const qc = useQueryClient();
  const session = useSession();
  const companyId = session.data?.activeCompanyId;
  const permissions = session.data?.companies.find(company => company.id === companyId)?.permissions ?? [];
  const canEdit = permissions.includes(pageKey === "items" ? "items.manage" : `${pageKey}.edit`);
  const listPath = config.endpoint;
  const query = useQuery({
    queryKey: ["inventory", listPath, companyId, search],
    queryFn: () => api<Collection>(`${listPath}?page=1&pageSize=100${search ? `&search=${encodeURIComponent(search)}` : ""}`)
  });
  const references = useQuery({
    queryKey: ["inventory", "item-references", companyId],
    enabled: pageKey === "items",
    queryFn: async () => {
      const read = async (path: string, permission: string) =>
        permissions.includes(permission) ? unwrap(await api<Collection>(path)) : undefined;
      const [units, categories, hsn, tax] = await Promise.all([
        read("/units", "units.view"), read("/item-categories?pageSize=100", "categories.view"),
        read("/hsn-codes", "taxes.view"), read("/gst-configurations", "taxes.view")
      ]);
      return { baseUnitId: units, categoryId: categories, hsnCodeId: hsn, taxConfigurationId: tax };
    }
  });
  function reset() {
    setEditing(null);
    setValues({});
  }
  const save = useMutation({
    mutationFn: () => {
      const payload: Record<string, string | boolean | null> = {};
      for (const field of config.fields) {
        const value = values[field.name]?.trim();
        if (value) payload[field.name] = value;
        else if (editing && ["categoryId", "hsnCodeId", "taxConfigurationId", "description"].includes(field.name) &&
          Object.hasOwn(values, field.name)) payload[field.name] = null;
      }
      if (pageKey === "items") {
        for (const key of ["batchTracked", "serialTracked"]) {
          if (Object.hasOwn(values, key)) payload[key] = values[key] === "true";
        }
      }
      return send(editing ? `${config.endpoint}/${editing}` : config.endpoint, payload, editing ? "PATCH" : "POST");
    },
    onSuccess: () => {
      reset();
      void qc.invalidateQueries({queryKey:["inventory"]});
    }
  });
  const activity = useMutation({
    mutationFn: (row: Row) => {
      const path = `${config.endpoint}/${String(row.id)}`;
      return pageKey === "units" || pageKey === "categories" ? send(`${path}/deactivate`) :
        send(path, { active: !row.active }, "PATCH");
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["inventory"] })
  });
  const editable = ["items", "categories", "units", "suppliers", "customers", "warehouses"].includes(pageKey);
  const activitySupported = ["items", "categories", "units", "warehouses"].includes(pageKey);
  const rows = unwrap(query.data ?? ({} as Collection));
  return <>
    <PageHeading eyebrow="COMPANY MASTER DATA" title={config.title} description="Manage company master records."/>
    <div className="inventory-layout">
      {(permissions.includes(config.permission) || editing) && <Panel className="form-panel">
        <h2>{editing ? "Edit record" : "Add record"}</h2>
        <form className="inventory-form" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
          {config.fields.map(field => {
            const reference = ["baseUnitId", "categoryId", "hsnCodeId", "taxConfigurationId"].includes(field.name);
            const options = references.data?.[field.name as keyof NonNullable<typeof references.data>];
            if (reference && !options) return null;
            const required = !["description", "categoryId", "hsnCodeId", "taxConfigurationId", "reorderLevel", "gstin", "pan", "state"].includes(field.name);
            return <label className="form-field" key={field.name}>{field.label}
              {options ? <select required={required} value={values[field.name] ?? ""} onChange={event => setValues({...values,[field.name]:event.target.value})}>
                <option value="">Select {field.label.toLowerCase()}</option>
                {options.filter(row => row.active !== false || row.id === values[field.name]).map(row =>
                  <option key={String(row.id)} value={String(row.id)}>{String(row.code)} · {String(row.name ?? row.description ?? "")}</option>)}
              </select> : field.options ? <select value={values[field.name]??"AVAILABLE"}
                onChange={event=>setValues({...values,[field.name]:event.target.value})}>
                {field.options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
              </select> : <input type={field.type ?? "text"} step={field.type === "number" ? "any" : undefined} required={required}
                value={values[field.name] ?? ""} onChange={event=>setValues({...values,[field.name]:event.target.value})}/>}
            </label>;
          })}
          {pageKey==="items"&&["batchTracked","serialTracked"].map(key=><label key={key}>
            <input type="checkbox" checked={values[key]==="true"} onChange={e=>setValues({...values,[key]:String(e.target.checked)})}/>
            {key==="batchTracked"?"Track batches":"Track serial numbers"}
          </label>)}
          <Button variant="primary" disabled={save.isPending || (pageKey === "items" && !editing && !references.data?.baseUnitId)}>Save</Button>
          {editing && <Button type="button" onClick={reset}>Cancel</Button>}
          {references.isError && <p className="form-error">{references.error.message}</p>}
          {save.isError && <p className="form-error">{save.error.message}</p>}
          {save.isSuccess && <StatusBadge status="success">Saved</StatusBadge>}
        </form>
      </Panel>}
      <Panel className="table-panel">
        <div className="panel-heading"><h2>{config.title}</h2>
          <input aria-label="Search" className="inventory-search" placeholder="Search" value={search} onChange={event=>setSearch(event.target.value)}/>
        </div>
        {query.isLoading ? <div className="loading-box">Loading…</div> :
          query.isError ? <p className="form-error">{query.error.message}</p> :
          <DataTable rows={rows} actions={canEdit && editable ? row => <>
            <Button onClick={() => {
              setEditing(String(row.id));
              setValues(Object.fromEntries([...config.fields, ...(pageKey === "items" ? [{name:"batchTracked"},{name:"serialTracked"}] : [])].filter(field => row[field.name] != null)
                .map(field => [field.name, String(row[field.name])])));
            }}>Edit</Button>
            {activitySupported && (row.active || pageKey === "items" || pageKey === "warehouses") &&
              <Button disabled={activity.isPending} onClick={() => {
                if (window.confirm(`${row.active ? "Deactivate" : "Activate"} ${String(row.code)}?`)) activity.mutate(row);
              }}>{row.active ? "Deactivate" : "Activate"}</Button>}
          </> : undefined}/>}
        {activity.isError && <p className="form-error">{activity.error.message}</p>}
      </Panel>
    </div>
    {pageKey === "hsn-tax" && permissions.includes("taxes.manage") && <TaxConfigurationPanel/>}
    {pageKey === "items" && permissions.includes("items.manage") && <AlternateUnitsPanel/>}
  </>;
}

function AlternateUnitsPanel(){const [itemId,setItemId]=useState("");const [form,setForm]=useState({unitId:"",factorToBase:"",effectiveFrom:new Date().toISOString().slice(0,10),effectiveTo:""});const qc=useQueryClient();const items=useQuery({queryKey:["inventory","items"],queryFn:()=>api<Collection>("/items?page=1&pageSize=100")});const units=useQuery({queryKey:["inventory","units"],queryFn:()=>api<Collection>("/units")});const conversions=useQuery({queryKey:["inventory","conversions",itemId],queryFn:()=>api<Collection>(`/items/${itemId}/conversions`),enabled:!!itemId});const create=useMutation({mutationFn:()=>send(`/items/${itemId}/conversions`,{...form,effectiveTo:form.effectiveTo||null}),onSuccess:()=>{setForm({...form,unitId:"",factorToBase:"",effectiveTo:""});void qc.invalidateQueries({queryKey:["inventory","conversions",itemId]});}});return <Panel className="table-panel"><h2>Alternate units</h2><div className="inventory-doc-form"><label className="form-field">Item<select value={itemId} onChange={e=>setItemId(e.target.value)}><option value="">Select item</option>{unwrap(items.data??({} as Collection)).map(i=><option key={String(i.id)} value={String(i.id)}>{String(i.code)} · {String(i.name)}</option>)}</select></label></div><form className="inventory-doc-form" onSubmit={e=>{e.preventDefault();create.mutate();}}><label className="form-field">Alternate unit<select required value={form.unitId} onChange={e=>setForm({...form,unitId:e.target.value})}><option value="">Select unit</option>{unwrap(units.data??({} as Collection)).map(u=><option key={String(u.id)} value={String(u.id)}>{String(u.code)} · {String(u.name)}</option>)}</select></label><label className="form-field">Factor to base unit<input required type="number" min="0.000001" step="0.000001" value={form.factorToBase} onChange={e=>setForm({...form,factorToBase:e.target.value})}/></label><label className="form-field">Effective from<input required type="date" value={form.effectiveFrom} onChange={e=>setForm({...form,effectiveFrom:e.target.value})}/></label><label className="form-field">Effective to<input type="date" value={form.effectiveTo} onChange={e=>setForm({...form,effectiveTo:e.target.value})}/></label><Button variant="primary" disabled={!itemId||create.isPending}>Save conversion</Button></form>{create.isError&&<p className="form-error">{create.error.message}</p>}<DataTable rows={unwrap(conversions.data??({} as Collection))}/></Panel>}

function TaxConfigurationPanel(){const [form,setForm]=useState({code:"",description:"",taxType:"GST",jurisdiction:"IN",cgstRate:"0",sgstRate:"0",igstRate:"0",cessRate:"0",effectiveFrom:new Date().toISOString().slice(0,10)});const qc=useQueryClient();const q=useQuery({queryKey:["inventory","gst-configurations"],queryFn:()=>api<Collection>("/gst-configurations")});const create=useMutation({mutationFn:()=>send("/gst-configurations",form),onSuccess:()=>{setForm({...form,code:"",description:""});void qc.invalidateQueries({queryKey:["inventory","gst-configurations"]});}});return <Panel className="table-panel tax-config-panel"><h2>GST configurations</h2><p>Tax configuration effective dates are checked for overlaps. Tax calculation is restricted until jurisdiction resolution rules are confirmed.</p><form className="inventory-doc-form" onSubmit={e=>{e.preventDefault();create.mutate();}}>{(["code","description","taxType","jurisdiction","cgstRate","sgstRate","igstRate","cessRate","effectiveFrom"] as const).map(key=><label className="form-field" key={key}>{key.replace(/[A-Z]/g,c=>` ${c}`).replace(/^./,c=>c.toUpperCase())}<input required type={key==="effectiveFrom"?"date":"text"} value={form[key]} onChange={e=>setForm({...form,[key]:e.target.value})}/></label>)}<Button variant="primary" disabled={create.isPending}>Save tax configuration</Button></form>{create.isError&&<p className="form-error">{create.error.message}</p>}{q.isLoading?<div className="loading-box">Loading…</div>:<DataTable rows={unwrap(q.data??({} as Collection))}/>}</Panel>}

function FinancialYears() {
  const session = useSession();
  const companyId = session.data?.activeCompanyId;
  const permissions = session.data?.companies.find(company => company.id === companyId)?.permissions ?? [];
  const [form, setForm] = useState({code:"",startDate:"",endDate:""});
  const qc = useQueryClient();
  const q = useQuery({queryKey:["inventory","financial-years",companyId],queryFn:()=>api<Collection>("/financial-years")});
  const refresh = () => void qc.invalidateQueries({queryKey:["inventory","financial-years"]});
  const create = useMutation({
    mutationFn: () => send("/financial-years", form),
    onSuccess: () => { setForm({code:"",startDate:"",endDate:""}); refresh(); }
  });
  const change = useMutation({
    mutationFn: ({ id, action, reason }: { id: string; action: "close" | "reopen"; reason?: string }) =>
      send(`/financial-years/${id}/${action}`, reason ? { reason } : undefined),
    onSuccess: refresh
  });
  return <>
    <PageHeading eyebrow="PERIOD CONTROL" title="Financial Years" description="Manage stock periods using company business dates."/>
    {permissions.includes("financial_years.manage") && <Panel className="form-panel">
      <h2>Create financial year</h2>
      <form className="inventory-form" onSubmit={event=>{event.preventDefault();create.mutate();}}>
        <label className="form-field">Code<input required value={form.code} onChange={event=>setForm({...form,code:event.target.value})}/></label>
        <label className="form-field">Start date<input required type="date" value={form.startDate} onChange={event=>setForm({...form,startDate:event.target.value})}/></label>
        <label className="form-field">End date<input required type="date" min={form.startDate} value={form.endDate} onChange={event=>setForm({...form,endDate:event.target.value})}/></label>
        <Button variant="primary" disabled={create.isPending}>Create</Button>
        {create.isError && <p className="form-error">{create.error.message}</p>}
      </form>
    </Panel>}
    <Panel className="table-panel"><h2>Financial years</h2>
      {q.isLoading ? <div className="loading-box">Loading…</div> : q.isError ?
        <p className="form-error">{q.error.message}</p> :
        <DataTable rows={unwrap(q.data ?? ({} as Collection))} actions={row => <>
          {row.status === "OPEN" && permissions.includes("finance.approve") &&
            <Button disabled={change.isPending} onClick={() => {
              if (window.confirm(`Close financial year ${String(row.code)}?`)) change.mutate({id:String(row.id),action:"close"});
            }}>Close</Button>}
          {row.status === "CLOSED" && permissions.includes("finance.period_reopen") && row.closedByUserId !== session.data?.user.id &&
            <Button disabled={change.isPending} onClick={() => {
              const reason = window.prompt("Reason for reopening the financial year");
              if (reason?.trim()) change.mutate({id:String(row.id),action:"reopen",reason:reason.trim()});
            }}>Reopen</Button>}
        </>}/>}
      {change.isError && <p className="form-error">{change.error.message}</p>}
    </Panel>
  </>;
}

function LocationLevelPage({level}:{level:"RACK"|"SHELF"|"BIN"}) {
  const session = useSession();
  const companyId = session.data?.activeCompanyId;
  const permissions = session.data?.companies.find(company => company.id === companyId)?.permissions ?? [];
  const [warehouseId,setWarehouseId] = useState("");
  const [parentId,setParentId] = useState("");
  const [form,setForm] = useState({code:"",name:"",stockCondition:"AVAILABLE"});
  const qc = useQueryClient();
  const warehouses = useQuery({queryKey:["inventory","warehouses",companyId],queryFn:()=>api<Collection>("/warehouses")});
  const locations = useQuery({
    queryKey:["inventory","locations",companyId,warehouseId],
    queryFn:()=>api<Collection>(`/warehouses/${warehouseId}/locations`),
    enabled:!!warehouseId
  });
  const all = unwrap(locations.data ?? ({} as Collection));
  const parentType = level === "RACK" ? "WAREHOUSE" : level === "SHELF" ? "RACK" : "SHELF";
  const warehouseRows = unwrap(warehouses.data ?? ({} as Collection));
  const parents = (parentType === "WAREHOUSE" ? warehouseRows.filter(row => row.id === warehouseId) :
    all.filter(row => row.type === parentType)).filter(row => row.active);
  const refresh = () => void qc.invalidateQueries({queryKey:["inventory","locations"]});
  const create = useMutation({
    mutationFn:()=>send(`/warehouses/${warehouseId}/locations`,{...form,type:level,parentId}),
    onSuccess:()=>{setForm({code:"",name:"",stockCondition:"AVAILABLE"});refresh();}
  });
  const edit = useMutation({
    mutationFn:({id,changes}:{id:string;changes:{name?:string;code?:string;active?:boolean}})=>
      send(`/locations/${id}`,changes,"PATCH"),
    onSuccess:refresh
  });
  const title = level[0]+level.slice(1).toLowerCase()+"s";
  return <>
    <PageHeading eyebrow="WAREHOUSE HIERARCHY" title={title}/>
    <Panel className="form-panel">
      <label className="form-field">Warehouse
        <select value={warehouseId} onChange={event=>{setWarehouseId(event.target.value);setParentId("");}}>
          <option value="">Select warehouse</option>
          {warehouseRows.map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.code)} · {String(row.name)}</option>)}
        </select>
      </label>
      {warehouses.isError && <p className="form-error">{warehouses.error.message}</p>}
      {permissions.includes("warehouses.create") && warehouseId && <form className="inventory-doc-form" onSubmit={event=>{event.preventDefault();create.mutate();}}>
        <label className="form-field">Parent {parentType.toLowerCase()}
          <select required value={parentId} onChange={event=>setParentId(event.target.value)}>
            <option value="">Select parent</option>
            {parents.map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.code)} · {String(row.name)}</option>)}
          </select>
        </label>
        <label className="form-field">Code<input required value={form.code} onChange={event=>setForm({...form,code:event.target.value})}/></label>
        <label className="form-field">Name<input required value={form.name} onChange={event=>setForm({...form,name:event.target.value})}/></label>
        {level==="BIN"&&<label className="form-field">Stock condition<select value={form.stockCondition}
          onChange={event=>setForm({...form,stockCondition:event.target.value})}>
          {conditionOptions.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
        </select></label>}
        <Button variant="primary" disabled={!parentId||create.isPending}>Create {level.toLowerCase()}</Button>
      </form>}
      {create.isError && <p className="form-error">{create.error.message}</p>}
    </Panel>
    {warehouseId && <Panel className="table-panel"><h2>{title}</h2>
      {locations.isLoading ? <div className="loading-box">Loading…</div> : locations.isError ?
        <p className="form-error">{locations.error.message}</p> :
        <DataTable rows={all.filter(row=>row.type===level)} actions={permissions.includes("warehouses.edit") ? row => <>
          <Button disabled={edit.isPending} onClick={()=>{
            const code=window.prompt("Location code",String(row.code));
            if (!code?.trim()) return;
            const name=window.prompt("Location name",String(row.name));
            if (name?.trim()) edit.mutate({id:String(row.id),changes:{code:code.trim(),name:name.trim()}});
          }}>Edit</Button>
          <Button disabled={edit.isPending} onClick={()=>{
            if (window.confirm(`${row.active ? "Deactivate" : "Activate"} ${String(row.code)}?`))
              edit.mutate({id:String(row.id),changes:{active:!row.active}});
          }}>{row.active ? "Deactivate" : "Activate"}</Button>
        </> : undefined}/>}
      {edit.isError && <p className="form-error">{edit.error.message}</p>}
    </Panel>}
  </>;
}

type PendingStockPost = { key:string; body:string; draftId?:string; draftOnly?:boolean };

type StockPageProps = {
  config: (typeof stockConfig)[string];
  queryClient: ReturnType<typeof useQueryClient>;
  userId?: string;
  companyId?: string | null;
  canApprove: boolean;
  initialDraft?: Row;
};

function DraftStockPage({ id, ...props }: StockPageProps & { id: string }) {
  const draft = useQuery({
    queryKey: ["inventory", "draft-editor", props.companyId, id],
    queryFn: () => api<{ document: Row }>(`/stock-documents/${encodeURIComponent(id)}`)
  });
  if (draft.isLoading) return <div className="loading-box">Loading draft…</div>;
  if (draft.isError) return <p className="form-error">{draft.error.message}</p>;
  const document = draft.data?.document;
  if (!document || document.type !== props.config.type || (document.movementKind === "PHYSICAL_COUNT") !== Boolean(props.config.physicalCount)) return <p className="form-error">Draft is unavailable.</p>;
  const saved = sessionStorage.getItem(JSON.stringify(["stockerp-stock-post", props.userId, props.companyId, props.config.physicalCount ? "PHYSICAL_COUNT" : props.config.type, id]));
  if (document.status !== "DRAFT" && !saved) return <p className="form-error">Only drafts can be edited.</p>;
  return <StockPage {...props} initialDraft={document}/>;
}

function StockPage({config,queryClient,userId,companyId,canApprove,initialDraft}:StockPageProps) {
  const navigate = useNavigate();
  const isDoc = Boolean(config.type);
  const [dispatchDraft,setDispatchDraft] = useState(false);
  const physicalCount = Boolean(config.physicalCount);
  const editingId = initialDraft ? String(initialDraft.id) : undefined;
  const [form,setForm] = useState({
    financialYearId:String(initialDraft?.financialYearId ?? ""),
    effectiveDate:String(initialDraft?.effectiveDate ?? new Date().toISOString()).slice(0,10),
    itemId:"",locationId:"",destinationLocationId:"",quantity:"",unitId:"",unitCost:"",
    reason:String(initialDraft?.reason ?? ""),
    movementKind:String(initialDraft?.movementKind ?? ""),
    referenceType:String(initialDraft?.referenceType ?? ""),
    referenceId:String(initialDraft?.referenceId ?? ""),
    referenceNumber:String(initialDraft?.referenceNumber ?? ""),
    batchNumber:"",serialNumber:"",manufacturedOn:"",expiresOn:"",
    remarks:String(initialDraft?.remarks ?? "")
  });
  type StagedLine = { itemId:string;locationId:string;destinationLocationId?:string;quantity:string;unitId?:string;unitCost:string;batchNumber?:string;serialNumber?:string;manufacturedOn?:string;expiresOn?:string };
  const [stagedLines,setStagedLines] = useState<StagedLine[]>(() => {
    const rows = Array.isArray(initialDraft?.lines) ? initialDraft.lines as Row[] : [];
    return [...rows].sort((a,b)=>Number(a.lineNumber)-Number(b.lineNumber)).map(line=>({
      itemId:String(line.itemId), locationId:String(line.locationId),
      destinationLocationId:line.destinationLocationId ? String(line.destinationLocationId) : undefined,
      quantity:String(physicalCount ? line.physicalQuantity : line.enteredQuantity),unitId:String(line.enteredUnitId),unitCost:String(line.unitCost),
      batchNumber:line.batchNumber ? String(line.batchNumber) : undefined,
      serialNumber:line.serialNumber ? String(line.serialNumber) : undefined,
      manufacturedOn:line.manufacturedOn ? String(line.manufacturedOn).slice(0, 10) : undefined,
      expiresOn:line.expiresOn ? String(line.expiresOn).slice(0, 10) : undefined
    }));
  });
  const path=config.endpoint;const q=useQuery({queryKey:["inventory",path],queryFn:()=>api<Collection>(`${path}?page=1&pageSize=100`),enabled:!isDoc});
  const years=useQuery({queryKey:["inventory","financial-years"],queryFn:()=>api<Collection>("/financial-years"),enabled:isDoc});const items=useQuery({queryKey:["inventory","items"],queryFn:()=>api<Collection>("/items?page=1&pageSize=100"),enabled:isDoc});const warehouses=useQuery({queryKey:["inventory","warehouses"],queryFn:()=>api<Collection>("/warehouses"),enabled:isDoc});
  const locations=useQuery({queryKey:["inventory","locations",unwrap(warehouses.data??({} as Collection)).map(x=>x.id)],queryFn:async()=>{const ws=unwrap(warehouses.data??({} as Collection));const all=await Promise.all(ws.map(w=>api<Collection>(`/warehouses/${w.id}/locations`)));return all.flatMap(unwrap);},enabled:isDoc&&!!warehouses.data});
  const selectedItem=unwrap(items.data??({} as Collection)).find(x=>x.id===form.itemId);
  const conversions=useQuery({
    queryKey:["inventory","conversions",companyId,form.itemId],
    queryFn:()=>api<Collection>(`/items/${form.itemId}/conversions`),
    enabled:isDoc && Boolean(form.itemId)
  });
  const availability = useQuery({
    queryKey:["inventory","availability",companyId,form.itemId,form.locationId],
    queryFn:()=>api<Collection>(`/inventory/balances?itemId=${encodeURIComponent(form.itemId)}&locationId=${encodeURIComponent(form.locationId)}&pageSize=1`),
    enabled:Boolean(form.itemId&&form.locationId&&["ISSUE","TRANSFER","ADJUSTMENT"].includes(config.type??""))
  });
  const selectTrackedStock = Boolean(form.itemId&&form.locationId&&
    (["ISSUE","TRANSFER"].includes(config.type??"")||config.type==="ADJUSTMENT"&&Number(form.quantity)<0));
  const trackingParams = new URLSearchParams({itemId:form.itemId,locationId:form.locationId,pageSize:"100"});
  const batchOptions = useQuery({
    queryKey:["inventory","issue-batches",companyId,trackingParams.toString()],
    queryFn:()=>api<Collection>(`/inventory/batches?${trackingParams}`),
    enabled:selectTrackedStock&&Boolean(selectedItem?.batchTracked)
  });
  const serialOptions = useQuery({
    queryKey:["inventory","issue-serials",companyId,trackingParams.toString(),form.batchNumber],
    queryFn:()=>api<Collection>(`/inventory/serials?${trackingParams}&availableOnly=true${form.batchNumber?"&batchNumber="+encodeURIComponent(form.batchNumber):""}`),
    enabled:selectTrackedStock&&Boolean(selectedItem?.serialTracked)
  });
  const trackingInput = {
    batchNumber: selectedItem?.batchTracked ? form.batchNumber || undefined : undefined,
    serialNumber: selectedItem?.serialTracked ? form.serialNumber || undefined : undefined,
    manufacturedOn: selectedItem?.batchTracked ? form.manufacturedOn || undefined : undefined,
    expiresOn: selectedItem?.batchTracked ? form.expiresOn || undefined : undefined
  };
  const alternateUnits=unwrap(conversions.data??({} as Collection))
    .filter(row=>row.active && String(row.effectiveFrom).slice(0,10)<=form.effectiveDate &&
      (!row.effectiveTo || String(row.effectiveTo).slice(0,10)>=form.effectiveDate))
    .map(row=>row.unit as Row)
    .filter(unit=>unit?.active);
  const knownLocations = new Map((locations.data??[]).map(location=>[location.id,location]));
  const stockLocations = (locations.data??[]).filter(location=>{
    if (!["WAREHOUSE","BIN"].includes(String(location.type))) return false;
    let current: Row | undefined = location;
    while (current?.active) {
      if (!current.parentId) return true;
      current = knownLocations.get(current.parentId);
    }
    return false;
  });
  const storageKey=JSON.stringify(["stockerp-stock-post",userId,companyId,physicalCount?"PHYSICAL_COUNT":config.type,...(editingId ? [editingId] : [])]);
  const [pending,setPending]=useState<PendingStockPost|null>(()=>{
    const saved=sessionStorage.getItem(storageKey);
    return saved?JSON.parse(saved) as PendingStockPost:null;
  });
  function remember(operation:PendingStockPost|null){
    if(operation)sessionStorage.setItem(storageKey,JSON.stringify(operation));
    else sessionStorage.removeItem(storageKey);
    setPending(operation);
  }
  const create=useMutation({
    mutationFn:async(saveDraft?:boolean)=>{
      if(!companyId||!userId)throw new Error("Select a company before posting.");
      let operation=pending??{
        key:crypto.randomUUID(),
        draftOnly:Boolean(editingId) || !canApprove || saveDraft,
        body:JSON.stringify({type:config.type,financialYearId:form.financialYearId,effectiveDate:form.effectiveDate,
          reason:form.reason, movementKind:physicalCount?"PHYSICAL_COUNT":form.movementKind||undefined,
          referenceType:form.referenceType||undefined,referenceId:form.referenceId||undefined,
          referenceNumber:form.referenceNumber||undefined,remarks:form.remarks||undefined,
          lines:[...stagedLines,...(form.itemId?[{
            itemId:form.itemId,locationId:form.locationId,
            destinationLocationId:config.type==="TRANSFER"?form.destinationLocationId:undefined,
            quantity:form.quantity,unitId:form.unitId||undefined,unitCost:form.unitCost||"0", ...trackingInput
          }]:[])].map(({quantity, ...line}) => physicalCount
            ? {...line, physicalQuantity:quantity, unitId:undefined}
            : {...line, quantity})})
      };
      remember(operation);
      const headers={"Idempotency-Key":operation.key,"X-Stock-Company":companyId};
      if(!operation.draftId){
        try{
          const result=await api<{document:{id:string}}>(editingId ? `${path}/${editingId}` : path,{method:editingId ? "PATCH" : "POST",headers,body:operation.body,signal:AbortSignal.timeout(35_000)});
          operation={...operation,draftId:result.document.id};
          remember(operation);
        }catch(error){
          const {status,code}=error as ApiError;
          if((status===400||status===404||status===409)&&!["IDEMPOTENCY_CONFLICT","COMPANY_CHANGED"].includes(code))remember(null);
          throw error;
        }
      }
      if(operation.draftOnly)return {posted:false};
      try {
      await api(`/stock-documents/${operation.draftId}/post`,{method:"POST",headers,signal:AbortSignal.timeout(35_000)});
    } catch (error) {
      const {status,code}=error as ApiError;
      if (status === 409 && ["STALE_PHYSICAL_COUNT","INSUFFICIENT_AVAILABLE_STOCK","STOCK_TRACKING_CONFLICT","INSUFFICIENT_STOCK"].includes(code))
        remember(null);
      throw error;
    }
      return {posted:true};
    },
    onSuccess:()=>{
      remember(null);
      setStagedLines([]);
      setForm(current=>({...current,itemId:"",quantity:"",unitCost:"",reason:""}));
      void queryClient.invalidateQueries({queryKey:["inventory"]});
      if (editingId) navigate("/inventory/stock-documents");
    }
  });
  return <><PageHeading eyebrow="INVENTORY" title={editingId ? `Edit ${config.title} draft` : config.title} description={isDoc?"Create and post a stock document. Posting is atomic and protected by server permissions.":"Company-scoped stock activity and verification."}/>{isDoc?<Panel className="form-panel">{pending?<div>
    <p>{pending.draftId?`Draft ${pending.draftId} is saved.`:"A stock submission is awaiting confirmation."}</p>
    <Button variant="primary" disabled={create.isPending} onClick={()=>create.mutate()}>{create.isPending?"Posting…":"Retry same submission"}</Button>
    {create.isError&&<p className="form-error">{create.error.message}</p>}
    {pending.draftId && <Link className="quiet-action" to="/inventory/stock-documents">View saved draft</Link>}
    </div>:<><form className="inventory-form inventory-doc-form" onSubmit={e=>{e.preventDefault();if(window.confirm(`${canApprove&&!editingId&&!dispatchDraft?"Post":"Save"} this ${config.title.toLowerCase()} document with ${stagedLines.length+(form.itemId?1:0)} line(s)?`))create.mutate(dispatchDraft);}}><label className="form-field">Financial year<select required value={form.financialYearId} onChange={e=>setForm({...form,financialYearId:e.target.value})}><option value="">Select period</option>{unwrap(years.data??({} as Collection)).filter(r=>r.status==="OPEN").map(r=><option key={String(r.id)} value={String(r.id)}>{String(r.code)} ({String(r.startDate).slice(0,10)} – {String(r.endDate).slice(0,10)})</option>)}</select></label><label className="form-field">Effective date<input required type="date" value={form.effectiveDate} onChange={e=>setForm({...form,effectiveDate:e.target.value,unitId:""})}/></label><label className="form-field">Item<select aria-label="Item" required={stagedLines.length===0} value={form.itemId} onChange={e=>setForm({...form,itemId:e.target.value,unitId:"",batchNumber:"",serialNumber:"",manufacturedOn:"",expiresOn:""})}><option value="">Select item</option>{unwrap(items.data??({} as Collection)).filter(i=>i.active).map(i=><option key={String(i.id)} value={String(i.id)}>{String(i.code)} · {String(i.name)}</option>)}</select></label><label className="form-field">Stock location<select aria-label="Stock location" required={stagedLines.length===0} value={form.locationId} onChange={e=>setForm({...form,locationId:e.target.value})}><option value="">Select warehouse or bin</option>{stockLocations.map(l=><option key={String(l.id)} value={String(l.id)}>{String(l.code)} · {String(l.name)}</option>)}</select></label>{config.type==="TRANSFER"&&<label className="form-field">Destination<select required={Boolean(form.itemId)} value={form.destinationLocationId} onChange={e=>setForm({...form,destinationLocationId:e.target.value})}><option value="">Select destination</option>{stockLocations.filter(l=>l.id!==form.locationId).map(l=><option key={String(l.id)} value={String(l.id)}>{String(l.code)} · {String(l.name)}</option>)}</select></label>}<label className="form-field">{physicalCount?"Counted quantity (base unit)":"Quantity"}<input min={physicalCount?0:undefined} required={stagedLines.length===0} type="number" step="0.000001" value={form.quantity} onChange={e=>setForm({...form,quantity:e.target.value})}/></label>{!physicalCount&&<label className="form-field">Unit<select value={form.unitId||String(selectedItem?.baseUnitId??"")} onChange={e=>setForm({...form,unitId:e.target.value})}><option value={String(selectedItem?.baseUnitId??"")}>{String((selectedItem?.baseUnit as Row | undefined)?.symbol??"Base unit")}</option>{alternateUnits.map(u=><option key={String(u.id)} value={String(u.id)}>{String(u.symbol)}</option>)}</select></label>}{["RECEIPT","OPENING","ADJUSTMENT"].includes(config.type??"")&&<label className="form-field">Unit cost (base unit)<input type="number" step="0.00000001" value={form.unitCost} onChange={e=>setForm({...form,unitCost:e.target.value})}/></label>}{config.type&&!physicalCount&&<label className="form-field">Movement type<select value={form.movementKind} onChange={e=>setForm({...form,movementKind:e.target.value})}>
      <option value="">General movement</option>{stockMovementKinds[config.type].filter(kind=>kind!=="PHYSICAL_COUNT").map(kind=><option key={kind} value={kind}>{kind.replaceAll("_"," ").toLowerCase()}</option>)}
    </select></label>}
    {!!selectedItem?.batchTracked&&<label className="form-field">Batch number<input list="stock-batch-options" required maxLength={200} value={form.batchNumber} onChange={e=>setForm({...form,batchNumber:e.target.value})}/></label>}
    {!!selectedItem?.serialTracked&&<label className="form-field">Serial number<input list="stock-serial-options" required maxLength={200} value={form.serialNumber} onChange={e=>setForm({...form,serialNumber:e.target.value})}/></label>}
    <datalist id="stock-batch-options">{unwrap(batchOptions.data??{}).filter(row=>config.type!=="ISSUE"||row.status!=="EXPIRED")
      .map(row=><option key={String(row.batchNumber)} value={String(row.batchNumber)}/>)}</datalist>
    <datalist id="stock-serial-options">{unwrap(serialOptions.data??{})
      .map(row=><option key={String(row.serialNumber)} value={String(row.serialNumber)}/>)}</datalist>
    {!!selectedItem?.batchTracked&&["OPENING","RECEIPT","ADJUSTMENT"].includes(config.type??"")&&<>
      <label className="form-field">Manufacture date<input type="date" value={form.manufacturedOn} onChange={e=>setForm({...form,manufacturedOn:e.target.value})}/></label>
      <label className="form-field">Expiry date<input type="date" value={form.expiresOn} onChange={e=>setForm({...form,expiresOn:e.target.value})}/></label>
    </>}
    {availability.data&&<p>Available at source (base unit) {String(unwrap(availability.data)[0]?.availableQuantity??"0")}</p>}
    {availability.isError&&<p className="form-error">{availability.error.message}</p>}
    <label className="form-field">Reference number<input maxLength={200} value={form.referenceNumber} onChange={e=>setForm({...form,referenceNumber:e.target.value})}/></label>
    <label className="form-field">Remarks<input maxLength={1000} value={form.remarks} onChange={e=>setForm({...form,remarks:e.target.value})}/></label>
    <label className="form-field">Reason<input required={config.type==="ADJUSTMENT"} value={form.reason} onChange={e=>setForm({...form,reason:e.target.value})}/></label><Button type="button" disabled={!form.itemId||!form.locationId||!form.quantity||(Boolean(selectedItem?.batchTracked)&&!form.batchNumber)||(Boolean(selectedItem?.serialTracked)&&!form.serialNumber)} onClick={()=>{setStagedLines([...stagedLines,{itemId:form.itemId,locationId:form.locationId,...(config.type==="TRANSFER"?{destinationLocationId:form.destinationLocationId}:{}),quantity:form.quantity,unitId:form.unitId||undefined,unitCost:form.unitCost||"0", ...trackingInput}]);setForm({...form,itemId:"",quantity:"",unitCost:"",unitId:"",destinationLocationId:"",batchNumber:"",serialNumber:"",manufacturedOn:"",expiresOn:""});}}>Add another line</Button>{config.type==="TRANSFER"&&canApprove&&!editingId&&<label>
      <input type="checkbox" checked={dispatchDraft} onChange={event=>setDispatchDraft(event.target.checked)}/>
      Save draft for dispatch
    </label>}<Button variant="primary" disabled={create.isPending||(!form.itemId&&!stagedLines.length)||(!form.itemId&&stagedLines.length===0)|| (Boolean(form.itemId)&&!form.locationId)}>{create.isPending?"Saving…":canApprove&&!editingId&&!dispatchDraft?"Create and post":"Save draft"}</Button>{create.isError&&<p className="form-error">{create.error.message}</p>}{create.isSuccess&&<StatusBadge status="success">{create.data.posted?"Posted":"Draft saved"}</StatusBadge>}</form>{stagedLines.length>0&&<div className="staged-lines"><b>{stagedLines.length} line(s) staged</b><DataTable rows={stagedLines.map((line,index)=>({...line,index}))} actions={row=><Button onClick={()=>setStagedLines(stagedLines.filter((_,index)=>index!==row.index))}>Remove line</Button>}/><Button onClick={()=>setStagedLines([])}>Clear staged lines</Button></div>}</>}<p className="info-strip">Negative stock remains blocked. GST is excluded from inventory value. Conversion choices are revalidated when the document posts.</p><Link to={`/inventory/stock-documents?type=${config.type}${physicalCount?"&movementKind=PHYSICAL_COUNT":""}`}>View saved documents</Link></Panel>:<Panel className="table-panel"><div className="panel-heading"><h2>{config.title}</h2><Button onClick={()=>void queryClient.invalidateQueries({queryKey:["inventory",path]})}>Refresh</Button></div>{q.isLoading?<div className="loading-box">Loading…</div>:q.isError?<p className="form-error">{q.error.message}</p>:config.endpoint.endsWith("reconciliation")?<pre className="reconciliation-result">{JSON.stringify(q.data,null,2)}</pre>:<DataTable rows={unwrap(q.data??({} as Collection))}/>}</Panel>}</>;
}

type InventoryActivityProps = {
  config: { title: string; endpoint: string };
  companyId?: string | null;
  valuation: boolean;
  canSetValuation: boolean;
  canEditReorder: boolean;
  reportMode?: "current" | "movement" | "ageing";
};

function InventoryActivity({ config, companyId, valuation, canSetValuation, canEditReorder, reportMode }: InventoryActivityProps) {
  const qc = useQueryClient();
  const session = useSession();
  const permissions = session.data?.companies.find(company=>company.id===companyId)?.permissions ?? [];
  const [page, setPage] = useState(1);
  const { search } = useLocation();
  const [filters, setFilters] = useState<Record<string,string>>(() => {
    const params = new URLSearchParams(search);
    return { batchNumber: params.get("batchNumber") ?? "", serialNumber: params.get("serialNumber") ?? "" };
  });
  const [detail, setDetail] = useState<Row>();
  const ledger = config.endpoint.endsWith("/ledger");
  const reorder = config.endpoint === "/inventory/reorder";
  const warehouses = useQuery({
    queryKey:["inventory","warehouses",companyId],
    queryFn:()=>api<Collection>("/warehouses"), enabled:permissions.includes("warehouses.view")
  });
  const items = useQuery({
    queryKey:["inventory","filter-items",companyId],
    queryFn:()=>api<Collection>("/items?pageSize=100"), enabled:permissions.includes("items.view")
  });
  const categories = useQuery({
    queryKey:["inventory","filter-categories",companyId],
    queryFn:()=>api<Collection>("/item-categories?pageSize=100"), enabled:permissions.includes("categories.view")
  });
  const locations = useQuery({
    queryKey:["inventory","filter-locations",companyId,filters.warehouseId],
    queryFn:()=>api<Collection>(`/warehouses/${encodeURIComponent(filters.warehouseId)}/locations`),
    enabled:Boolean(filters.warehouseId)&&permissions.includes("warehouses.view")
  });
  const trackingReport = /\/(batches|serials|expiry)$/.test(config.endpoint);
  const hasDates = ledger || reportMode === "movement" || reportMode === "ageing" || trackingReport;
  const supportsTrackingFilters = hasDates;
  const years = useQuery({
    queryKey:["inventory","filter-years",companyId], queryFn:()=>api<Collection>("/financial-years"),
    enabled:hasDates&&permissions.includes("financial_years.view")
  });
  const pageSize = 25;
  const parameters = new URLSearchParams({
    page: String(page), pageSize: String(pageSize),
    ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value))
  });
  const rowsQuery = useQuery({
    queryKey: ["inventory", config.endpoint, companyId, parameters.toString()],
    queryFn: () => api<Collection>(`${config.endpoint}?${parameters}`)
  });
  const policy = useQuery({
    queryKey: ["inventory", "valuation-policy", companyId],
    queryFn: () => api<{ stockValuationMethod: string; locked: boolean }>("/inventory/valuation-policy"),
    enabled: valuation
  });
  const setPolicy = useMutation({
    mutationFn: (stockValuationMethod: string) => api("/inventory/valuation-policy", {
      method:"PATCH", headers:{"X-Stock-Company": companyId ?? ""}, body:JSON.stringify({stockValuationMethod})
    }),
    onSuccess: () => void qc.invalidateQueries({queryKey:["inventory","valuation-policy",companyId]})
  });
  const rows = unwrap(rowsQuery.data ?? {});
  const update = (key: string, value: string) => {
    setPage(1);
    setDetail(undefined);
    setFilters(current => ({ ...current, ...(key==="warehouseId"?{locationId:"",parentLocationId:""}:{}), [key]: value }));
  };
  const displayRows = ledger ? rows.map((row, index) => ({
    id: index,
    date: String(row.effectiveDate).slice(0, 10),
    document: (row.document as Row)?.documentNumber,
    item: (row.item as Row)?.name,
    location: (row.location as Row)?.name,
    movement: (row.document as Row)?.movementKind ?? row.entryType,
    quantity: row.signedBaseQuantity,
    value: row.signedInventoryValue,
    method: row.valuationMethod
  })) : config.endpoint.endsWith("/balances") ? rows.map((row, index) => ({
    id: index, item: (row.item as Row)?.name, location: (row.location as Row)?.name, condition: (row.location as Row)?.stockCondition,
    opening:row.openingQuantity, inward:row.totalInward, outward:row.totalOutward, closing:row.closingQuantity,
    reserved:row.reservedQuantity, available:row.availableQuantity, value: row.inventoryValue,
    damaged:row.damagedQuantity, rejected:row.rejectedQuantity, inTransit:row.inTransitQuantity
  })) : rows.map((row, index) => ({ ...row, id: index }));

  return <>
    <PageHeading eyebrow="INVENTORY" title={config.title} description="Review posted stock for the active company."/>
    {valuation && <Panel className="form-panel">
      <h2>Valuation method</h2>
      {policy.isLoading && <div className="loading-box">Loading policy…</div>}
      {policy.isError && <p className="form-error">{policy.error.message}</p>}
      {policy.data && <label className="form-field">Company policy
        <select disabled={!canSetValuation||policy.data.locked||setPolicy.isPending} value={policy.data.stockValuationMethod}
          onChange={event=>{ if(window.confirm("Change the company inventory valuation method?")) setPolicy.mutate(event.target.value); }}>
          <option value="WEIGHTED_AVERAGE">Moving weighted average</option>
          <option value="FIFO">First in, first out</option>
        </select>
      </label>}
      {policy.data?.locked && <p>Policy is fixed by posted inventory history.</p>}
      {setPolicy.isError && <p className="form-error">{setPolicy.error.message}</p>}
    </Panel>}
    <Panel className="table-panel">
      <div className="inventory-doc-form">
        <label className="form-field">Search<input value={filters.search??""} onChange={event=>update("search",event.target.value)}/></label>
        {warehouses.data && <label className="form-field">Warehouse<select value={filters.warehouseId??""} onChange={event=>update("warehouseId",event.target.value)}>
          <option value="">All warehouses</option>
          {unwrap(warehouses.data??{}).filter(row=>row.active).map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.name)}</option>)}
        </select></label>}
        {warehouses.isError && <p className="form-error">{warehouses.error.message}</p>}
        {items.data && <label className="form-field">Product<select value={filters.itemId??""} onChange={event=>update("itemId",event.target.value)}>
          <option value="">All products</option>{unwrap(items.data).map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.code)} · {String(row.name)}</option>)}
        </select></label>}
        {categories.data && <label className="form-field">Category<select value={filters.categoryId??""} onChange={event=>update("categoryId",event.target.value)}>
          <option value="">All categories</option>{unwrap(categories.data).map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.name)}</option>)}
        </select></label>}
        {locations.data && <label className="form-field">Location<select value={filters.parentLocationId||filters.locationId||""} onChange={event=>{
          const id = event.target.value;
          const row = unwrap(locations.data??{}).find(location=>location.id===id);
          const branch = row?.type==="RACK"||row?.type==="SHELF";
          setPage(1);
          setDetail(undefined);
          setFilters(current=>({...current,locationId:branch?"":id,parentLocationId:branch?id:""}));
        }}>
          <option value="">All locations</option>{unwrap(locations.data).map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.code)} · {String(row.name)}</option>)}
        </select></label>}
        {hasDates && <>
          {<label className="form-field">{reportMode==="ageing"?"Received from":"From"}<input type="date" value={filters.from??""} onChange={event=>update("from",event.target.value)}/></label>}
          <label className="form-field">{reportMode==="ageing"?"As of":"To"}<input type="date" value={filters.to??""} onChange={event=>update("to",event.target.value)}/></label>
        </>}
        {supportsTrackingFilters&&<>
          <label className="form-field">Batch<input value={filters.batchNumber??""} onChange={event=>update("batchNumber",event.target.value)}/></label>
          <label className="form-field">Serial<input value={filters.serialNumber??""} onChange={event=>update("serialNumber",event.target.value)}/></label>
        </>}
        {years.data&&<label className="form-field">Financial year<select value={filters.financialYearId??""}
          onChange={event=>update("financialYearId",event.target.value)}>
          <option value="">All years</option>{unwrap(years.data).map(row=><option key={String(row.id)} value={String(row.id)}>{String(row.code)}</option>)}
        </select></label>}
        {hasDates&&<>
          <label className="form-field">Transaction<select value={filters.type??""} onChange={event=>update("type",event.target.value)}>
            <option value="">All</option>{["OPENING","RECEIPT","ISSUE","TRANSFER","ADJUSTMENT","REVERSAL"].map(type=><option key={type}>{type}</option>)}
          </select></label>
        </>}
        <label className="form-field">Order<select value={filters.sort??"desc"} onChange={event=>update("sort",event.target.value)}>
          <option value="desc">{reportMode==="ageing"?"Oldest stock first":"Descending"}</option>
          <option value="asc">{reportMode==="ageing"?"Newest stock first":"Ascending"}</option>
        </select></label>
      </div>
      {rowsQuery.isLoading ? <div className="loading-box">Loading…</div> :
        rowsQuery.isError ? <p className="form-error">{rowsQuery.error.message}</p> :
        <DataTable rows={displayRows} maxColumns={config.endpoint.endsWith("/balances") ? 13 : 8} actions={row=><Button onClick={()=>setDetail(rows[Number(row.id)])}>Details</Button>}/>}
      {displayRows.length>0&&permissions.includes("inventory.export")&&<Button onClick={()=>exportInventoryRows(displayRows,config.title)}>Export page</Button>}
      {displayRows.length>0&&permissions.includes("inventory.print")&&<Button onClick={()=>window.print()}>Print page</Button>}
      <Button disabled={page<=1} onClick={()=>{setDetail(undefined);setPage(page-1);}}>Previous</Button>
      <span> Page {page} </span>
      <Button disabled={page*pageSize>=(rowsQuery.data?.total??0)} onClick={()=>{setDetail(undefined);setPage(page+1);}}>Next</Button>
    </Panel>
    {detail && <Panel className="table-panel">
      <div className="panel-heading"><h2>Record details</h2><Button onClick={()=>setDetail(undefined)}>Close</Button></div>
      <pre className="reconciliation-result">{JSON.stringify(detail,null,2)}</pre>
      {reorder && canEditReorder && <ReorderEditor key={String(detail.id) + String(filters.warehouseId)} detail={detail}
        companyId={companyId} warehouseId={filters.warehouseId} onSaved={()=>{setDetail(undefined);void qc.invalidateQueries({queryKey:["inventory"]});}}/>}
      {config.endpoint.endsWith("/batches") && <Link to={`/inventory/stock-ledger?batchNumber=${encodeURIComponent(String(detail.batchNumber))}`}>Batch movements</Link>}
      {config.endpoint.endsWith("/serials") && <Link to={`/inventory/stock-ledger?serialNumber=${encodeURIComponent(String(detail.serialNumber))}`}>Serial movements</Link>}
    </Panel>}
  </>;
}

function ReorderEditor({ detail, companyId, warehouseId, onSaved }: {
  detail: Row; companyId?: string | null; warehouseId?: string; onSaved: () => void;
}) {
  const fields = [
    { name:"minimumStock", label:"Minimum stock" }, { name:"maximumStock", label:"Maximum stock" },
    { name:"reorderLevel", label:"Reorder level" }, { name:"reorderQuantity", label:"Reorder quantity" },
    { name:"safetyStock", label:"Safety stock" }, { name:"leadTimeDays", label:"Lead time (days)" }
  ];
  const [form,setForm] = useState(() => Object.fromEntries(fields.map(field => [field.name, String(detail[field.name] ?? "")])));
  const save = useMutation({
    mutationFn: () => api("/inventory/reorder", {
      method:"PATCH", headers:{"X-Stock-Company": companyId ?? ""},
      body:JSON.stringify({ ...form, itemId:detail.id, warehouseId:warehouseId||undefined,
        maximumStock:form.maximumStock||null, leadTimeDays:Number(form.leadTimeDays) })
    }),
    onSuccess:onSaved
  });
  return <form className="inventory-doc-form" onSubmit={event=>{
    event.preventDefault();
    if (window.confirm(warehouseId?"Save warehouse reorder policy?":"Save company reorder policy?")) save.mutate();
  }}>
    {fields.map(field=><label className="form-field" key={field.name}>{field.label}
      <input type="number" min="0" step={field.name==="leadTimeDays"?"1":"0.000001"}
        required={field.name!=="maximumStock"} value={form[field.name]}
        onChange={event=>setForm({...form,[field.name]:event.target.value})}/>
    </label>)}
    <Button variant="primary" disabled={save.isPending}>Save policy</Button>
    {save.isError&&<p className="form-error">{save.error.message}</p>}
  </form>;
}

function exportInventoryRows(rows: Row[], title: string) {
  const columns = [...new Set(rows.flatMap(row=>Object.keys(row)))].filter(key=>key!=="id");
  const escape = (value: unknown) => {
    const text = format(value);
    const safe = /^\s*[=+@-]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const csv = [columns.map(escape).join(","), ...rows.map(row=>columns.map(key=>escape(row[key])).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], {type:"text/csv;charset=utf-8"}));
  const download = document.createElement("a");
  download.href = url;
  download.download = title.toLowerCase().replaceAll(" ","-") + ".csv";
  download.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

const reportOptions = [
  ["stock-summary","Stock balance"],["by-item","Stock by product"],["by-category","Stock by category"],
  ["by-warehouse","Warehouse-wise stock"],["by-bin","Bin-wise stock"],["receipts","Stock inward"],
  ["issues","Stock outward"],["opening-stock","Opening stock"],["movement","Stock movement"],
  ["valuation","Stock valuation movements"],["historical-balances","Historical stock balances"],
  ["fifo-ageing","FIFO stock ageing"],["weighted-ageing","Weighted-average stock ageing"],["batches","Batch-wise stock"],
  ["serials","Serial-wise stock"],["reorder","Low stock and reorder"],["expiry","Expiry"],
  ["damaged-rejected","Damaged and rejected movements"],["transfers","Stock transfers"],
  ["adjustments","Stock adjustments"],["physical-counts","Verified physical counts"],["reversals","Stock reversals"]
] as const;
function ReportHome({companyId}:{companyId?:string|null}) {
  const summary = useQuery({
    queryKey:["inventory","report-summary",companyId],
    queryFn:()=>api<{totalInventoryValue:string; trackedItemLocations:number; lowStock:number; outOfStock:number}>("/inventory/summary")
  });
  const [report,setReport] = useState<string>("stock-summary");
  const title = reportOptions.find(option=>option[0]===report)?.[1] ?? "Stock report";
  const current = ["stock-summary","by-item","by-category","by-warehouse","by-bin","batches","serials","reorder","expiry"].includes(report);
  return <>
    <PageHeading eyebrow="REPORTS" title="Inventory Reports" description="Review company stock positions and posted movements."/>
    {summary.isLoading&&<div className="loading-box">Loading stock summary…</div>}
    {summary.isError&&<p className="form-error">{summary.error.message}</p>}
    {summary.data&&<div className="metrics-grid">
      <article className="metric-card"><span>Inventory value</span><div className="metric-value">₹{summary.data.totalInventoryValue}</div></article>
      <article className="metric-card"><span>Tracked item locations</span><div className="metric-value">{summary.data.trackedItemLocations}</div></article>
      <article className="metric-card"><span>Low stock</span><div className="metric-value">{summary.data.lowStock}</div>
        <div className="metric-note">{summary.data.outOfStock} out of stock</div></article>
    </div>}
    <Panel className="form-panel"><label className="form-field">Report
      <select aria-label="Report" value={report} onChange={event=>setReport(event.target.value)}>
        {reportOptions.map(([value,label])=><option value={value} key={value}>{label}</option>)}
      </select>
    </label></Panel>
    <InventoryActivity key={report} companyId={companyId} config={{title,endpoint:`/inventory/reports/${report}`}}
      reportMode={current?"current":report.endsWith("-ageing")?"ageing":"movement"}
      valuation={false} canSetValuation={false} canEditReorder={false}/>
  </>;
}

type DocumentAction = {
  id: string; action: "post" | "reverse" | "dispatch" | "receive"; key: string; reason?: string;
  receipt?: { financialYearId: string; effectiveDate: string };
};

function StockDocumentsPage() {
  const qc = useQueryClient();
  const [selected, setSelected] = useState("");
  const [receiving, setReceiving] = useState("");
  const [receiptDate, setReceiptDate] = useState(new Date().toISOString().slice(0,10));
  const [receiptYear, setReceiptYear] = useState("");
  const session = useSession();
  const companyId = session.data?.activeCompanyId;
  const userId = session.data?.user.id;
  const storageKey = JSON.stringify(["stockerp-document-action", userId, companyId]);
  const legacyKey = (id: string) => JSON.stringify(["stockerp-stock-reverse", userId, companyId, id]);
  const [pending, setPending] = useState<DocumentAction | null>(() => {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) return JSON.parse(saved) as DocumentAction;
    // Earlier releases stored the reversal claim under the original document ID.
    const prefix = JSON.stringify(["stockerp-stock-reverse", userId, companyId]).slice(0, -1) + ",";
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const [, , , id] = JSON.parse(key) as [string, string, string, string];
      const operation = JSON.parse(sessionStorage.getItem(key)!) as Pick<DocumentAction, "key" | "reason">;
      return { ...operation, id, action: "reverse" };
    }
    return null;
  });
  const { search } = useLocation();
  const initialFilters = new URLSearchParams(search);
  const [page,setPage] = useState(1);
  const [type,setType] = useState(initialFilters.get("type")??"");
  const [status,setStatus] = useState("");
  const [documentSearch,setDocumentSearch] = useState("");
  const params = new URLSearchParams({page:String(page),pageSize:"25"});
  if(type)params.set("type",type);
  if(status)params.set("status",status);
  if(documentSearch)params.set("search",documentSearch);
  const movementKind = initialFilters.get("movementKind");
  if(movementKind&&type==="ADJUSTMENT")params.set("movementKind",movementKind);
  const q = useQuery({
    queryKey: ["inventory", "stock-documents", companyId, params.toString()],
    queryFn: () => api<Collection>(`/stock-documents?${params}`),
    enabled: Boolean(companyId)
  });
  const receiptYears = useQuery({
    queryKey:["inventory","receipt-years",companyId], queryFn:()=>api<Collection>("/financial-years"), enabled:Boolean(receiving)
  });
  const detail = useQuery({
    queryKey: ["inventory", "stock-document", companyId, selected],
    queryFn: () => api<{ document: Row }>(`/stock-documents/${selected}`),
    enabled: Boolean(companyId && selected)
  });
  function clearPending(operation: DocumentAction) {
    sessionStorage.removeItem(storageKey);
    if (operation.action === "reverse") sessionStorage.removeItem(legacyKey(operation.id));
    setPending(null);
  }
  const submit = useMutation({
    mutationFn: async (operation: DocumentAction) => {
      if (!companyId || !userId) throw new Error("Select a company before changing stock.");
      sessionStorage.setItem(storageKey, JSON.stringify(operation));
      setPending(operation);
      try {
        return await api(`/stock-documents/${operation.id}/${operation.action}`, {
          method: "POST",
          headers: { "Idempotency-Key": operation.key, "X-Stock-Company": companyId },
          body: operation.action === "reverse" ? JSON.stringify({ reason: operation.reason }) : operation.receipt ? JSON.stringify(operation.receipt) : undefined,
          signal: AbortSignal.timeout(35_000)
        });
      } catch (error) {
        const { status, code } = error as ApiError;
        if ([400, 404, 409].includes(status) &&
            !["IDEMPOTENCY_CONFLICT", "COMPANY_CHANGED", "TRANSACTION_CONFLICT"].includes(code)) clearPending(operation);
        throw error;
      }
    },
    onSuccess: (_result, operation) => {
      clearPending(operation);
      if (operation.action === "receive") setReceiving("");
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    }
  });
  const permissions = session.data?.companies.find(c => c.id === companyId)?.permissions ?? [];
  const editPermissions: Record<string,string> = {
    OPENING:"inventory.opening.manage",RECEIPT:"inventory.receive",ISSUE:"inventory.issue",
    TRANSFER:"inventory.transfer",ADJUSTMENT:"inventory.adjust"
  };
  const editPaths = new Map(Object.entries(stockConfig).map(([path,value])=>[
    value.physicalCount ? "PHYSICAL_COUNT" : String(value.type), path
  ]));
  const editPath = (row: Row) => editPaths.get(row.movementKind === "PHYSICAL_COUNT" ? "PHYSICAL_COUNT" : String(row.type));
  const rows = unwrap(q.data ?? ({} as Collection));
  function reverse(row: Row) {
    const id = String(row.id);
    const saved = sessionStorage.getItem(legacyKey(id));
    if (saved) {
      const operation = JSON.parse(saved) as Pick<DocumentAction, "key" | "reason">;
      submit.mutate({ ...operation, id, action: "reverse" });
      return;
    }
    const reason = window.prompt("Confirm full reversal by entering a reason");
    if (reason?.trim()) submit.mutate({ id, action: "reverse", key: crypto.randomUUID(), reason: reason.trim() });
  }
  return <>
    <PageHeading eyebrow="INVENTORY" title="Stock Documents" description="Review drafts, post approved documents, and trace reversals."/>
    <Panel className="table-panel">
      <h2>Documents</h2>
      <div className="inventory-doc-form">
        <label className="form-field">Search<input value={documentSearch} onChange={event=>{setDocumentSearch(event.target.value);setPage(1);}}/></label>
        <label className="form-field">Type<select value={type} onChange={event=>{setType(event.target.value);setPage(1);}}>
          <option value="">All</option>{["OPENING","RECEIPT","ISSUE","TRANSFER","ADJUSTMENT","REVERSAL"].map(value=><option key={value}>{value}</option>)}
        </select></label>
        <label className="form-field">Status<select value={status} onChange={event=>{setStatus(event.target.value);setPage(1);}}>
          <option value="">All</option>{["DRAFT","POSTED","REVERSED"].map(value=><option key={value}>{value}</option>)}
        </select></label>
      </div>
      {pending && <div>
        <p>Pending {pending.action} for document {pending.id}{pending.reason ? ` · ${pending.reason}` : ""}</p>
        <Button disabled={submit.isPending} onClick={() => submit.mutate(pending)}>Retry same operation</Button>
      </div>}
      {submit.isError && <p className="form-error">{submit.error.message}</p>}
      {q.isLoading ? <div className="loading-box">Loading…</div> :
        q.isError ? <p className="form-error">{q.error.message}</p> :
        !rows.length ? <EmptyState title="No stock documents yet" description="Create a stock document from the Inventory menu."/> :
        <div className="responsive-table-wrap"><table className="erp-table">
          <thead><tr><th>Document</th><th>Type</th><th>Status</th><th>Effective date</th><th>Lines</th><th>Actions</th></tr></thead>
          <tbody>{rows.map(row => <tr key={String(row.id)}>
            <td>{String(row.documentNumber)}</td><td>{String(row.type)}</td><td>{
              row.status === "POSTED" && row.transitDispatch
                ? (row.transitDispatch as Row).receiptId
                  ? (row.transitDispatch as Row).receipt && ((row.transitDispatch as Row).receipt as Row).status === "REVERSED"
                    ? "RECEIPT REVERSED" : "RECEIVED"
                  : "IN TRANSIT"
                : String(row.status)
            }</td>
            <td>{String(row.effectiveDate).slice(0, 10)}</td><td>{Array.isArray(row.lines) ? row.lines.length : 0}</td>
            <td>
              <Button onClick={() => setSelected(String(row.id))}>Details</Button>
              {row.status === "DRAFT" && permissions.includes("inventory.edit") &&
                permissions.includes(editPermissions[String(row.type)]) && editPath(row) &&
                <Link className="quiet-action" to={`/inventory/${editPath(row)}?draft=${encodeURIComponent(String(row.id))}`}>Edit draft</Link>}
              {row.status === "DRAFT" && permissions.includes("inventory.approve") &&
                <Button disabled={Boolean(pending)} onClick={() => {
                  if (window.confirm(`Post ${String(row.documentNumber)}?`))
                    submit.mutate({ id: String(row.id), action: "post", key: crypto.randomUUID() });
                }}>Post</Button>}
              {row.type==="TRANSFER" && permissions.includes("inventory.approve") && permissions.includes("inventory.transfer") && <>
                {row.status==="DRAFT"&&<Button disabled={Boolean(pending)} onClick={()=>{
                  if(window.confirm("Dispatch this transfer into transit?"))
                    submit.mutate({id:String(row.id), action:"dispatch", key:crypto.randomUUID()});
                }}>Dispatch</Button>}
                {row.status==="POSTED"&&Boolean(row.transitDispatch)&&!(row.transitDispatch as Row).receiptId&&
                  <Button disabled={Boolean(pending)} onClick={()=>{setReceiptYear("");setReceiving(String(row.id));}}>Receive</Button>}
              </>}
              {row.status === "POSTED" && !["OPENING", "REVERSAL"].includes(String(row.type)) &&
                permissions.includes("inventory.cancel") && Array.isArray(row.lines) && row.lines.some(line=>Number((line as Row).baseQuantity)!==0) &&
                <Button disabled={Boolean(pending)} onClick={() => reverse(row)}>Reverse</Button>}
            </td>
          </tr>)}</tbody>
        </table></div>}
      <Button disabled={page<=1} onClick={()=>setPage(page-1)}>Previous</Button>
      <span> Page {page} </span>
      <Button disabled={page*25>=(q.data?.total??0)} onClick={()=>setPage(page+1)}>Next</Button>
    </Panel>
    {receiving&&<Panel className="form-panel">
      <form className="inventory-doc-form" onSubmit={event=>{
        event.preventDefault();
        if(window.confirm("Receive the full dispatched quantity?")) submit.mutate({
          id:receiving,action:"receive",key:crypto.randomUUID(),
          receipt:{financialYearId:receiptYear,effectiveDate:receiptDate}
        });
      }}>
        <label className="form-field">Receipt financial year<select required value={receiptYear} onChange={event=>setReceiptYear(event.target.value)}>
          <option value="">Select period</option>{unwrap(receiptYears.data??{}).filter(row=>row.status==="OPEN").map(row=>
            <option key={String(row.id)} value={String(row.id)}>{String(row.code)}</option>)}
        </select></label>
        <label className="form-field">Receipt date<input type="date" required value={receiptDate} onChange={event=>setReceiptDate(event.target.value)}/></label>
        <Button variant="primary" disabled={Boolean(pending)}>Post full receipt</Button>
        <Button type="button" onClick={()=>setReceiving("")}>Cancel</Button>
        {receiptYears.isError&&<p className="form-error">{receiptYears.error.message}</p>}
      </form>
    </Panel>}
    {selected && <Panel className="table-panel">
      <div className="panel-heading"><h2>Document details</h2><Button onClick={() => setSelected("")}>Close</Button></div>
      {detail.isLoading ? <div className="loading-box">Loading…</div> : detail.isError ?
        <p className="form-error">{detail.error.message}</p> :
        <pre className="reconciliation-result">{JSON.stringify(detail.data?.document, null, 2)}</pre>}
    </Panel>}
  </>;
}

function DataTable({rows, actions, maxColumns = 8}:{rows:Row[]; actions?:(row: Row) => React.ReactNode; maxColumns?:number}) {
  const columns = useMemo(() => [...new Set(rows.flatMap(row => Object.keys(row)))]
    .filter(key => key !== "companyId" && key !== "id").slice(0, maxColumns), [rows,maxColumns]);
  if (!rows.length) return <EmptyState title="No records yet" description="Records will appear after they are created for this company."/>;
  return <div className="responsive-table-wrap"><table className="erp-table">
    <thead><tr>{columns.map(key => <th key={key}>{key.replace(/([A-Z])/g," $1")}</th>)}{actions && <th>Actions</th>}</tr></thead>
    <tbody>{rows.map((row, index) => <tr key={String(row.id ?? index)}>
      {columns.map(key => <td key={key}>{format(row[key])}</td>)}{actions && <td>{actions(row)}</td>}
    </tr>)}</tbody>
  </table></div>;
}
