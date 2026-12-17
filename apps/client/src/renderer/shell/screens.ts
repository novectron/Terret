import { Archive, CalendarClock, Gauge, type LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import { UsageScreen } from "../usage/UsageScreen.tsx";
import { ArchiveScreen } from "./ArchiveScreen.tsx";
import { SchedulesScreen } from "./SchedulesScreen.tsx";

type ScreenPlace = "top" | "footer";

/** Pages the sidebar opens besides chats and teams. Body renders a Screen, then a panel if it has one. */
export const SCREENS: readonly { id: string; title: string; icon: LucideIcon; place: ScreenPlace; Body: ComponentType }[] = [
  { id: "schedules", title: "Schedules", icon: CalendarClock, place: "top", Body: SchedulesScreen },
  { id: "archive", title: "Archive", icon: Archive, place: "footer", Body: ArchiveScreen },
  { id: "usage", title: "Usage", icon: Gauge, place: "footer", Body: UsageScreen },
];
