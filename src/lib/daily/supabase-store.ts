import { randomUUID } from "crypto";

import { generateDailyEntriesFromTemplate } from "@/lib/daily/generate-from-template";
import { sortDailyEntries } from "@/lib/daily/sort";
import type { DailyEntry, DailySegment } from "@/lib/daily/types";
import { getEmployeeById } from "@/lib/employees/store";
import { assertValidShiftSegments } from "@/lib/schedule/validate-segments";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

const ENTRY_SELECT = `
  id,
  schedule_date,
  team_id,
  employee_id,
  part_time_name,
  is_part_time,
  is_off,
  is_swap_off,
  source,
  updated_at,
  employee:employees(name),
  segments:daily_schedule_segments(sort_order, time_in, time_out)
`;

interface ScheduleRow {
  id: string;
  schedule_date: string;
  team_id: string;
  employee_id: string | null;
  part_time_name: string | null;
  is_part_time: boolean;
  is_off: boolean;
  is_swap_off: boolean | null;
  source: "template" | "manual";
  updated_at: string;
  employee: { name: string } | { name: string }[] | null;
  segments: { sort_order: number; time_in: string; time_out: string }[] | null;
}

function unwrapRelation<T>(value: T | T[] | null): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value;
}

function mapRow(row: ScheduleRow): DailyEntry {
  const employee = unwrapRelation(row.employee);
  const segments = (row.segments ?? [])
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((segment) => ({
      timeIn: segment.time_in.slice(0, 5),
      timeOut: segment.time_out.slice(0, 5),
    }));

  return {
    id: row.id,
    scheduleDate: row.schedule_date,
    teamId: row.team_id,
    employeeId: row.employee_id,
    employeeName:
      row.is_part_time && row.part_time_name
        ? row.part_time_name
        : employee?.name ?? "Unknown",
    partTimeName: row.part_time_name,
    isPartTime: row.is_part_time,
    isOff: row.is_off,
    isSwapOff: Boolean(row.is_swap_off),
    source: row.source,
    segments,
    updatedAt: row.updated_at,
  };
}

function toDbTime(time: string): string {
  return time.length === 5 ? `${time}:00` : time;
}

async function fetchEntries(teamId: string, date: string): Promise<DailyEntry[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("daily_schedules")
    .select(ENTRY_SELECT)
    .eq("team_id", teamId)
    .eq("schedule_date", date);

  if (error) throw new Error(error.message);
  return sortDailyEntries((data ?? []).map((row) => mapRow(row as ScheduleRow)));
}

async function deleteTeamDate(teamId: string, date: string): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase
    .from("daily_schedules")
    .delete()
    .eq("team_id", teamId)
    .eq("schedule_date", date);

  if (error) throw new Error(error.message);
}

async function insertEntries(entries: DailyEntry[]): Promise<void> {
  if (entries.length === 0) return;

  const supabase = createSupabaseAdminClient();
  const { error: scheduleError } = await supabase.from("daily_schedules").insert(
    entries.map((entry) => ({
      id: entry.id,
      schedule_date: entry.scheduleDate,
      team_id: entry.teamId,
      employee_id: entry.employeeId,
      part_time_name: entry.partTimeName,
      is_part_time: entry.isPartTime,
      is_off: entry.isOff,
      is_swap_off: entry.isSwapOff,
      source: entry.source,
      updated_at: entry.updatedAt,
    })),
  );

  if (scheduleError) {
    throw new Error(
      `${scheduleError.message}. Run supabase/seed.sql on your Supabase project if teams/employees are missing.`,
    );
  }

  const segmentRows = entries.flatMap((entry) =>
    entry.isOff
      ? []
      : entry.segments.map((segment, index) => ({
          daily_schedule_id: entry.id,
          sort_order: index + 1,
          time_in: toDbTime(segment.timeIn),
          time_out: toDbTime(segment.timeOut),
        })),
  );

  if (segmentRows.length === 0) return;

  const { error: segmentError } = await supabase
    .from("daily_schedule_segments")
    .insert(segmentRows);

  if (segmentError) throw new Error(segmentError.message);
}

function buildValidatedEntries(input: {
  teamId: string;
  date: string;
  entries: Array<{
    id?: string;
    employeeId: string | null;
    employeeName: string;
    partTimeName: string | null;
    isPartTime: boolean;
    isOff: boolean;
    isSwapOff?: boolean;
    segments: DailySegment[];
    source?: "template" | "manual";
  }>;
}): DailyEntry[] {
  const now = new Date().toISOString();

  return input.entries.map((entry) => {
    const isOff = entry.isOff;
    const isSwapOff = isOff ? false : Boolean(entry.isSwapOff);
    const segments = isOff
      ? []
      : entry.segments
          .filter((segment) => segment.timeIn && segment.timeOut)
          .slice(0, 3);

    if (!isOff && segments.length === 0) {
      throw new Error(`${entry.employeeName}: working shifts need a time segment.`);
    }
    if (!isOff) {
      assertValidShiftSegments(segments, entry.employeeName);
    }

    return {
      id: entry.id ?? randomUUID(),
      scheduleDate: input.date,
      teamId: input.teamId,
      employeeId: entry.employeeId,
      employeeName: entry.employeeName,
      partTimeName: entry.partTimeName,
      isPartTime: entry.isPartTime,
      isOff,
      isSwapOff,
      source: entry.source ?? "manual",
      segments,
      updatedAt: now,
    };
  });
}

async function resolveDayEntries(teamId: string, date: string): Promise<DailyEntry[]> {
  const existing = await fetchEntries(teamId, date);
  const fromTemplate = await generateDailyEntriesFromTemplate(teamId, date);

  if (existing.length === 0) {
    return fromTemplate;
  }

  const existingEmployeeIds = new Set(
    existing
      .map((entry) => entry.employeeId)
      .filter((employeeId): employeeId is string => employeeId !== null),
  );
  const missingFromTemplate = fromTemplate.filter(
    (entry) => entry.employeeId && !existingEmployeeIds.has(entry.employeeId),
  );

  if (missingFromTemplate.length === 0) {
    return existing;
  }

  return sortDailyEntries([...existing, ...missingFromTemplate]);
}

/** Read from Supabase; if empty or partial, merge with weekly template in memory (no DB write until Save day). */
export async function getOrCreateDailyEntries(
  teamId: string,
  date: string,
): Promise<DailyEntry[]> {
  return resolveDayEntries(teamId, date);
}

export async function listDailyEntriesForDate(
  date: string,
  teamId?: string,
): Promise<DailyEntry[]> {
  const supabase = createSupabaseAdminClient();
  let query = supabase
    .from("daily_schedules")
    .select(ENTRY_SELECT)
    .eq("schedule_date", date);

  if (teamId) {
    query = query.eq("team_id", teamId);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return sortDailyEntries((data ?? []).map((row) => mapRow(row as ScheduleRow)));
}

/** Every saved daily row, paged past the PostgREST 1000-row cap. */
export async function listAllDailyEntries(): Promise<DailyEntry[]> {
  const supabase = createSupabaseAdminClient();
  const pageSize = 1000;
  const entries: DailyEntry[] = [];
  let from = 0;
  let previousFirstId = "";

  for (;;) {
    const { data, error } = await supabase
      .from("daily_schedules")
      .select(ENTRY_SELECT)
      .order("schedule_date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(error.message);

    const rows = (data ?? []) as ScheduleRow[];
    const firstId = rows[0]?.id ?? "";
    if (rows.length === 0 || firstId === previousFirstId) break;
    previousFirstId = firstId;
    entries.push(...rows.map((row) => mapRow(row)));
    if (rows.length < pageSize) break;
    from += pageSize;
  }

  return entries;
}

/** Distinct schedule dates that already have saved daily rows. */
export async function listSavedScheduleDates(): Promise<string[]> {
  const supabase = createSupabaseAdminClient();
  // PostgREST / Supabase default max_rows is 1000 — page so we never drop later dates.
  const pageSize = 1000;
  const dates = new Set<string>();
  let from = 0;

  for (;;) {
    const { data, error } = await supabase
      .from("daily_schedules")
      .select("schedule_date")
      .order("schedule_date", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(error.message);

    const rows = data ?? [];
    for (const row of rows) {
      dates.add(row.schedule_date as string);
    }
    if (rows.length < pageSize) break;
    from += pageSize;
  }

  return [...dates].sort();
}

export async function saveDailyEntries(input: {
  teamId: string;
  date: string;
  entries: Array<{
    id?: string;
    employeeId: string | null;
    employeeName: string;
    partTimeName: string | null;
    isPartTime: boolean;
    isOff: boolean;
    isSwapOff?: boolean;
    segments: DailySegment[];
    source?: "template" | "manual";
  }>;
}): Promise<DailyEntry[]> {
  const saved = buildValidatedEntries(input);
  await deleteTeamDate(input.teamId, input.date);
  await insertEntries(saved);
  return sortDailyEntries(saved);
}

export async function resetDailyToTemplate(
  teamId: string,
  date: string,
): Promise<DailyEntry[]> {
  await deleteTeamDate(teamId, date);
  return getOrCreateDailyEntries(teamId, date);
}

export async function addPartTimeEntry(input: {
  teamId: string;
  date: string;
  employeeId: string;
}): Promise<DailyEntry> {
  const employee = await getEmployeeById(input.employeeId);
  if (!employee || !employee.active) {
    throw new Error("Employee not found.");
  }
  if (employee.employmentType !== "part_time") {
    throw new Error("Choose a part-time employee from the roster.");
  }
  if (employee.teamId !== input.teamId) {
    throw new Error("Employee is not on this team.");
  }

  const dbExisting = await fetchEntries(input.teamId, input.date);
  if (dbExisting.some((entry) => entry.employeeId === employee.id)) {
    throw new Error(`${employee.name} is already on this day's schedule.`);
  }

  if (dbExisting.length === 0) {
    const baseEntries = await generateDailyEntriesFromTemplate(input.teamId, input.date);
    await insertEntries(baseEntries);
  } else {
    const fromTemplate = await generateDailyEntriesFromTemplate(input.teamId, input.date);
    const dbEmployeeIds = new Set(
      dbExisting
        .map((entry) => entry.employeeId)
        .filter((employeeId): employeeId is string => employeeId !== null),
    );
    const missingFromTemplate = fromTemplate.filter(
      (entry) => entry.employeeId && !dbEmployeeIds.has(entry.employeeId),
    );
    if (missingFromTemplate.length > 0) {
      await insertEntries(missingFromTemplate);
    }
  }

  const entry: DailyEntry = {
    id: randomUUID(),
    scheduleDate: input.date,
    teamId: input.teamId,
    employeeId: employee.id,
    employeeName: employee.name,
    partTimeName: null,
    isPartTime: true,
    isOff: false,
    isSwapOff: false,
    source: "manual",
    segments: [{ timeIn: "09:00", timeOut: "17:00" }],
    updatedAt: new Date().toISOString(),
  };

  await insertEntries([entry]);
  return entry;
}

export async function removeDailyEntry(entryId: string): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase.from("daily_schedules").delete().eq("id", entryId);
  if (error) throw new Error(error.message);
}
