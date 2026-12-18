import type { RequestStatus } from "@one-connector/contracts";

export interface StatusSurfaceStyle {
  card: string;
  selectedCard: string;
  badge: string;
  dot: string;
  label: string;
}

const STATUS_STYLES: Record<RequestStatus, StatusSurfaceStyle> = {
  success: {
    card: "border-emerald-200/80 bg-emerald-50/45 hover:bg-emerald-50/80",
    selectedCard: "border-emerald-400 bg-emerald-50/90 ring-2 ring-emerald-500/25 shadow-xs",
    badge: "border-emerald-200 bg-emerald-100/80 text-emerald-800",
    dot: "bg-emerald-500",
    label: "Success",
  },
  error: {
    card: "border-rose-200/90 bg-rose-50/55 hover:bg-rose-50/85",
    selectedCard: "border-rose-400 bg-rose-50/95 ring-2 ring-rose-500/25 shadow-xs",
    badge: "border-rose-200 bg-rose-100/80 text-rose-800",
    dot: "bg-rose-500",
    label: "Error",
  },
  busy: {
    card: "border-amber-200/90 bg-amber-50/55 hover:bg-amber-50/85",
    selectedCard: "border-amber-400 bg-amber-50/95 ring-2 ring-amber-500/25 shadow-xs",
    badge: "border-amber-200 bg-amber-100/80 text-amber-800",
    dot: "bg-amber-500",
    label: "Busy",
  },
  aborted: {
    card: "border-orange-200/90 bg-orange-50/55 hover:bg-orange-50/85",
    selectedCard: "border-orange-400 bg-orange-50/95 ring-2 ring-orange-500/25 shadow-xs",
    badge: "border-orange-200 bg-orange-100/80 text-orange-800",
    dot: "bg-orange-500",
    label: "Aborted",
  },
  blocked: {
    card: "border-fuchsia-200/90 bg-fuchsia-50/55 hover:bg-fuchsia-50/85",
    selectedCard: "border-fuchsia-400 bg-fuchsia-50/95 ring-2 ring-fuchsia-500/25 shadow-xs",
    badge: "border-fuchsia-200 bg-fuchsia-100/80 text-fuchsia-800",
    dot: "bg-fuchsia-500",
    label: "Blocked",
  },
};

const PENDING_STYLE: StatusSurfaceStyle = {
  card: "border-zinc-200/90 bg-white hover:bg-zinc-50",
  selectedCard: "border-sky-400 bg-sky-50/70 ring-2 ring-sky-500/20 shadow-xs",
  badge: "border-zinc-200 bg-zinc-100 text-zinc-700",
  dot: "bg-zinc-400",
  label: "Pending",
};

export function getStatusSurface(status: RequestStatus | null | undefined): StatusSurfaceStyle {
  if (!status) return PENDING_STYLE;
  return STATUS_STYLES[status] ?? PENDING_STYLE;
}
