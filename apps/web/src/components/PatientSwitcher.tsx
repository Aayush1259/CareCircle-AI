import { useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import toast from "react-hot-toast";
import type { PatientSummary } from "@carecircle/shared";
import { useAppData } from "@/context/AppDataContext";
import { localDay } from "@/lib/format";
import { roleHomePath, roleLabel } from "@/lib/roles";
import { Button, Field, Input, Modal, cn } from "./ui";

/** Every patient this person looks after, with their role for each one. */
export const PatientList = ({ onOpened }: { onOpened?: () => void }) => {
  const { bootstrap, openPatient } = useAppData();
  const navigate = useNavigate();
  if (!bootstrap) return null;

  const open = async (patient: PatientSummary) => {
    onOpened?.();
    if (patient.id === bootstrap.patient.id) return;
    try {
      await openPatient(patient.id);
      navigate(roleHomePath(patient.accessRole), { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "We could not open that record.");
    }
  };

  return (
    <ul className="grid gap-2.5">
      {(bootstrap.patients ?? []).map((patient) => {
        const isOpen = patient.id === bootstrap.patient.id;
        return (
          <li key={patient.id}>
            <button
              type="button"
              aria-current={isOpen || undefined}
              onClick={() => void open(patient)}
              className={cn(
                "flex min-h-[60px] w-full items-center gap-4 rounded-[1.3rem] border px-4 py-3 text-left transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-brand/20",
                isOpen ? "border-brand/40 bg-brandSoft/60" : "border-borderColor bg-white hover:border-brand/40",
              )}
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brandSoft font-bold text-brandDark" aria-hidden="true">
                {patient.name[0]}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-bold text-textPrimary">{patient.name}</span>
                <span className="block text-sm text-textSecondary">Your role: {roleLabel(patient.accessRole)}</span>
              </span>
              {isOpen ? (
                <span className="flex shrink-0 items-center gap-1 text-sm font-semibold text-brandDark">
                  <Check className="h-4 w-4" aria-hidden="true" /> Open now
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
};

const emptyPatient = { name: "", preferredName: "", dateOfBirth: "", primaryDiagnosis: "" };

export const PatientSwitcher = () => {
  const { bootstrap, openPatient, request } = useAppData();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(emptyPatient);
  if (!bootstrap) return null;

  const { patient, viewer } = bootstrap;
  const close = () => {
    setOpen(false);
    setAdding(false);
    setForm(emptyPatient);
  };

  const addPatient = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await request<{ patient: PatientSummary }>("/patients", { method: "POST", body: JSON.stringify(form) });
      close();
      await openPatient(result.patient.id);
      navigate("/dashboard", { replace: true });
      toast.success(`${result.patient.name} was added. Only you can see this record until you invite someone.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setForm((current) => ({ ...current, [key]: event.target.value })),
  });

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={`Patient: ${patient.preferredName ?? patient.name}. Change patient`}
        className="flex min-h-[44px] min-w-0 max-w-full items-center gap-2 rounded-xl border border-brand/25 bg-white px-3.5 text-sm font-bold text-textPrimary transition-colors hover:border-brand/50 focus:outline-none focus-visible:ring-4 focus-visible:ring-brand/20"
      >
        <span className="font-medium text-textSecondary">Patient</span>
        <span className="truncate">{patient.preferredName ?? patient.name}</span>
        <ChevronsUpDown className="h-4 w-4 shrink-0 text-textSecondary" aria-hidden="true" />
      </button>

      {/* The header blurs what is behind it, which would trap a pop-up window inside it. */}
      {createPortal(
      <Modal open={open} title={adding ? "Add a patient" : "Choose a patient"} onClose={close} className="max-w-lg">
        {adding ? (
          <form className="grid gap-4" onSubmit={(event) => void addPatient(event)}>
            <Field label="Full name">
              <Input required maxLength={120} autoComplete="off" {...field("name")} />
            </Field>
            <Field label="What you call them (optional)">
              <Input maxLength={60} autoComplete="off" {...field("preferredName")} />
            </Field>
            <Field label="Date of birth">
              <Input required type="date" max={localDay()} {...field("dateOfBirth")} />
            </Field>
            <Field label="Main health condition (optional)">
              <Input maxLength={120} autoComplete="off" {...field("primaryDiagnosis")} />
            </Field>
            <p className="text-sm text-textSecondary">This makes a separate record. Nobody on another patient's care team can see it unless you invite them.</p>
            <div className="flex flex-wrap justify-end gap-3">
              <Button type="button" variant="ghost" onClick={() => setAdding(false)}>Back</Button>
              <Button type="submit" disabled={saving}>{saving ? "Adding..." : "Add patient"}</Button>
            </div>
          </form>
        ) : (
          <div className="grid gap-4">
            <p className="text-sm text-textSecondary">Each record is separate. You see one patient at a time, and your role can be different for each.</p>
            <PatientList onOpened={close} />
            {viewer.role === "doctor" ? (
              <p className="text-sm text-textSecondary">To add a patient, ask the family to invite you to the care team.</p>
            ) : (
              <Button type="button" variant="secondary" onClick={() => setAdding(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" /> Add another patient
              </Button>
            )}
          </div>
        )}
      </Modal>,
      document.body,
      )}
    </>
  );
};
