import React, { useState, useMemo, useCallback, useRef, useEffect, lazy, Suspense } from "react";
import { Plus, X, Upload, Download, CloudUpload, Wand2, AlertTriangle, Users, Ear, Eye, Languages, FileText, ChevronDown, ChevronUp, Trash2, RotateCcw, Grid3x3, Info, Check, Cloud, Loader2, StickyNote, Flag, LogOut, Bell } from "lucide-react";
import { exportRosterSheetToDrive, pickRosterFileFromDrive, loadAppStateFromDrive, saveAppStateToDrive, requestInteractiveSignIn } from "./googleDrive";
import { extractTextFromPdf } from "./pdf";
import { loadPersistedState, savePersistedState, LEGACY_STORAGE_KEY, userStorageKey } from "./localPersistence";
import { parseRosterCsv, buildRosterCsv } from "./rosterCsv.js";

const DRIVE_SHEET_FILENAME = "Teacher Connect Roster";

// Tiptap adds real bundle weight, so it's only fetched the first time a
// student card is actually expanded, not on initial page load.
const RichTextEditor = lazy(() => import("./RichTextEditor.jsx"));

// ---------- Design tokens ----------
// Deep slate / warm paper / brass accent / sage-good / clay-conflict
const T = {
  ink: "#1F2A24",
  paper: "#FAF7F0",
  paperDim: "#F1ECE0",
  graphite: "#3D3D3D",
  line: "#D9D2C0",
  brass: "#B8862F",
  brassSoft: "#EFE1C4",
  sage: "#5C7A5C",
  sageSoft: "#E1EADB",
  clay: "#A6452F",
  claySoft: "#F2DDD5",
  slate: "#2E3A33",
};

const uid = () => Math.random().toString(36).slice(2, 10);

// Behavior notes are now rich text (HTML); user-typed observation text
// must be escaped before being spliced into it as a raw string.
const escapeHtml = (str) => str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Rich-text fields (iep, behaviorNotes) store HTML, not plain text — Tiptap
// leaves an empty tag like "<p></p>" behind after the last character is
// deleted, which is non-blank as a raw string even though there's nothing
// to show. Strip tags before checking for real content.
const hasTextContent = (html) => Boolean(html && html.replace(/<[^>]*>/g, "").trim());

// One-time migration for data saved before "Has IEP" became its own
// checkbox: back then the badge was derived from non-empty notes text,
// so a student with real notes but no `hasIep` field yet (undefined,
// not explicitly false) should keep showing the badge rather than
// losing it the moment this ships.
// Derives the notification list live from current state, rather than
// persisting a separate queue — each item either resolves itself once
// the underlying data changes (IEP notes get filled in, students get
// seated) or it wouldn't be safe to "dismiss" independent of the data
// anyway. `unseated` only fires once a period has an actual chart
// (`hasGenerated`), so periods nobody's started seating yet don't nag.
function computeNotifications(periods, periodOrder) {
  const items = [];
  for (const periodName of periodOrder) {
    const p = periods[periodName];
    if (!p) continue;
    for (const s of p.students) {
      if (s.hasIep && !hasTextContent(s.iep)) {
        items.push({
          id: `iep-${s.id}`,
          periodName,
          studentId: s.id,
          message: `${s.name || "A student"} is marked as having an IEP but has no accommodation notes yet`,
        });
      }
    }
    if (p.hasGenerated) {
      const unseatedCount = p.students.filter((s) => !Object.values(p.assignment).includes(s.id)).length;
      if (unseatedCount > 0) {
        items.push({
          id: `unseated-${periodName}`,
          periodName,
          studentId: null,
          message: `${unseatedCount} student${unseatedCount === 1 ? "" : "s"} not yet seated in ${periodName}`,
        });
      }
    }
  }
  return items;
}

function migratePeriodStudents(periodState) {
  if (!periodState?.students) return periodState;
  return {
    ...periodState,
    students: periodState.students.map((s) =>
      s.hasIep === undefined ? { ...s, hasIep: hasTextContent(s.iep) } : s
    ),
  };
}

// Distinguishes "the current token doesn't have Drive permission"
// (401/403 — recoverable by re-consenting) from other failures like a
// dropped connection, since only the former has a clear fix: prompt
// the teacher to reconnect rather than leaving them stuck on "offline".
const isAuthScopeError = (err) => /\(401\)|\(403\)/.test(err?.message || "");

function emptyStudent(name = "") {
  return {
    id: uid(),
    name,
    hasIep: false,
    iep: "",
    el: false,
    elLevel: "",
    behaviorNotes: "",
    vision: false,
    hearing: false,
    academicLevel: "medium", // low, medium, high
    friends: [], // ids they work well with / want near
    avoid: [], // ids they must NOT sit near
    observationLog: [], // [{id, date, text, flagged}]
  };
}

// ---------- Periods ----------
const PERIODS = ["Period 1", "Period 2", "Period 3", "Period 4", "Period 5", "Period 6", "Advisory"];

function defaultPeriodState() {
  return {
    students: [],
    layoutType: "grid", // grid | pods | pairs
    rows: 4,
    cols: 5,
    numPods: 6,
    perPod: 4,
    numPairs: 10,
    pairCols: 5,
    options: {
      balanceAcademic: true,
      separateBehavior: true,
      honorFriends: true,
    },
    assignment: {},
    violations: [],
    hasGenerated: false,
    periodNotes: "",
  };
}

// ---------- Parsing bulk paste ----------
function parseBulkNames(text) {
  return text
    .split(/\n|,/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => emptyStudent(name));
}

// ---------- Parsing uploaded roster files (.csv / .txt) ----------
function parseRosterFile(text, filename = "") {
  const isCsv = filename.toLowerCase().endsWith(".csv") || text.includes(",");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];

  if (isCsv) {
    const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
    const nameIdx = header.findIndex((h) => h === "name" || h === "student" || h === "student name");
    const firstIdx = header.findIndex((h) => h === "first" || h === "first name" || h === "firstname");
    const lastIdx = header.findIndex((h) => h === "last" || h === "last name" || h === "lastname");
    const hasHeader = nameIdx !== -1 || firstIdx !== -1 || lastIdx !== -1;
    const dataLines = hasHeader ? lines.slice(1) : lines;

    return dataLines
      .map((line) => {
        const cols = line.split(",").map((c) => c.trim());
        let name = "";
        if (hasHeader && nameIdx !== -1) {
          name = cols[nameIdx] || "";
        } else if (hasHeader && (firstIdx !== -1 || lastIdx !== -1)) {
          name = [cols[firstIdx], cols[lastIdx]].filter(Boolean).join(" ");
        } else {
          name = cols.length >= 2 ? `${cols[1]} ${cols[0]}` : cols[0];
        }
        return name.trim();
      })
      .filter(Boolean)
      .map((name) => emptyStudent(name));
  }

  return lines.map((name) => emptyStudent(name));
}

// ---------- Parsing PDF rosters ----------
// PDF text extraction reconstructs lines from text-item positions, not
// real delimiters, and roster PDFs commonly mix in headers/footers
// (school name, period, dates, codes, column labels) alongside the
// actual names. Filter those out with a few name-shaped heuristics
// rather than treating every non-empty line as a student — still
// best-effort (multi-column layouts can still misread), which is why
// the caller prompts the teacher to review the imported roster after.
const PDF_METADATA_KEYWORDS = [
  "student name", "first name", "last name", "roster", "period", "school",
  "grade", "teacher", "course", "section", "date", "page", "district",
  "attendance", "advisory", "homeroom", "room", "campus", "printed",
  "generated", "code", "class",
];

// Extracts a name from a line of PDF text, or null if the line doesn't
// look like it contains one. Rather than rejecting the whole line when
// it contains a digit, this pulls out the longest run of consecutive
// name-shaped tokens — so a table row like "John Smith  10  Rm 204"
// (grade/room sharing the same visual line as the name, which pdf.js
// merges into one line) still yields "John Smith" instead of nothing.
function extractNameFromLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (/[:@]/.test(trimmed)) return null; // "School: Lincoln High", emails

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const wordPattern = /^[A-Za-z][A-Za-z'-]*[,.]?$/;

  let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const isNameWord = i < tokens.length && wordPattern.test(tokens[i]);
    if (isNameWord) {
      if (curLen === 0) curStart = i;
      curLen++;
    } else {
      if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
      curLen = 0;
    }
  }
  if (bestLen < 2 || bestLen > 4) return null; // real names are ~2-4 words

  const candidate = tokens.slice(bestStart, bestStart + bestLen).join(" ");
  const lower = candidate.toLowerCase();
  if (PDF_METADATA_KEYWORDS.some((kw) => lower.includes(kw))) return null;

  return candidate;
}

function parsePdfRosterText(text) {
  return text
    .split(/\r?\n/)
    .map(extractNameFromLine)
    .filter(Boolean)
    .map((name) => emptyStudent(name));
}

// ---------- Seating algorithm ----------
function generateSeatingChart(students, seats, options) {
  const { balanceAcademic, separateBehavior, honorFriends } = options;

  const neighborMap = {};
  seats.forEach((s) => (neighborMap[s.id] = []));
  seats.forEach((a) => {
    seats.forEach((b) => {
      if (a.id === b.id) return;
      const sameGroup = a.groupId && a.groupId === b.groupId;
      const adjacentGrid =
        a.groupId == null &&
        b.groupId == null &&
        a.row === b.row &&
        Math.abs(a.col - b.col) === 1;
      const rowBehind =
        a.groupId == null &&
        b.groupId == null &&
        a.col === b.col &&
        Math.abs(a.row - b.row) === 1;
      if (sameGroup || adjacentGrid || rowBehind) {
        neighborMap[a.id].push(b.id);
      }
    });
  });

  const studentsShuffled = [...students].sort(() => Math.random() - 0.5);
  const seatOrder = [...seats].sort((a, b) => a.row - b.row || a.col - b.col);

  const assignment = {};
  const studentSeat = {};
  const placed = new Set();

  function conflictScore(studentId, seatId) {
    const student = students.find((s) => s.id === studentId);
    let score = 0;
    const neighbors = neighborMap[seatId] || [];
    for (const nSeatId of neighbors) {
      const neighborStudentId = assignment[nSeatId];
      if (!neighborStudentId) continue;
      const neighborStudent = students.find((s) => s.id === neighborStudentId);
      if (!neighborStudent) continue;

      if (
        student.avoid.includes(neighborStudentId) ||
        neighborStudent.avoid.includes(studentId)
      ) {
        score += 10000;
      }
      if (
        honorFriends &&
        (student.friends.includes(neighborStudentId) ||
          neighborStudent.friends.includes(studentId))
      ) {
        score -= 5;
      }
      if (
        separateBehavior &&
        hasTextContent(student.behaviorNotes) &&
        hasTextContent(neighborStudent.behaviorNotes)
      ) {
        score += 40;
      }
      if (balanceAcademic && student.academicLevel === neighborStudent.academicLevel) {
        score += 8;
      }
    }
    return score;
  }

  const priorityFront = studentsShuffled.filter(
    (s) => s.vision || s.hearing || (s.el && s.elLevel === "beginning")
  );
  const frontSeats = seatOrder.filter((s) => s.row <= 1);
  const restSeats = seatOrder.filter((s) => s.row > 1);
  const orderedSeatsForFront = [...frontSeats, ...restSeats];

  const remainingStudents = studentsShuffled.filter((s) => !priorityFront.includes(s));
  const fillQueue = [...priorityFront, ...remainingStudents];

  for (const student of fillQueue) {
    let bestSeat = null;
    let bestScore = Infinity;
    const candidateSeats =
      priorityFront.includes(student) && !placed.has(student.id) ? orderedSeatsForFront : seatOrder;

    for (const seat of candidateSeats) {
      if (assignment[seat.id]) continue;
      const score = conflictScore(student.id, seat.id);
      const jitter = Math.random() * 2;
      if (score + jitter < bestScore) {
        bestScore = score + jitter;
        bestSeat = seat;
      }
    }
    if (bestSeat) {
      assignment[bestSeat.id] = student.id;
      studentSeat[student.id] = bestSeat.id;
      placed.add(student.id);
    }
  }

  const violations = [];
  for (const seat of seats) {
    const sid = assignment[seat.id];
    if (!sid) continue;
    const student = students.find((s) => s.id === sid);
    for (const nSeatId of neighborMap[seat.id] || []) {
      const nId = assignment[nSeatId];
      if (!nId) continue;
      if (student.avoid.includes(nId)) {
        const nStudent = students.find((s) => s.id === nId);
        const key = [sid, nId].sort().join("-");
        if (!violations.find((v) => v.key === key)) {
          violations.push({ key, a: student.name, b: nStudent.name });
        }
      }
    }
  }

  return { assignment, violations };
}

// ---------- Seat geometry builders ----------
function buildGrid(rows, cols) {
  const seats = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      seats.push({ id: `r${r}c${c}`, row: r, col: c, groupId: null });
    }
  }
  return seats;
}

function buildPods(numPods, perPod) {
  const seats = [];
  const cols = Math.min(numPods, 4);
  for (let p = 0; p < numPods; p++) {
    const podRow = Math.floor(p / cols);
    const podCol = p % cols;
    for (let i = 0; i < perPod; i++) {
      seats.push({ id: `pod${p}s${i}`, row: podRow, col: podCol, groupId: `pod${p}`, seatIndexInGroup: i });
    }
  }
  return seats;
}

function buildPairs(numPairs, cols) {
  const seats = [];
  for (let p = 0; p < numPairs; p++) {
    const row = Math.floor(p / cols);
    const col = p % cols;
    seats.push({ id: `pair${p}a`, row, col, groupId: `pair${p}`, seatIndexInGroup: 0 });
    seats.push({ id: `pair${p}b`, row, col, groupId: `pair${p}`, seatIndexInGroup: 1 });
  }
  return seats;
}

// ---------- Main App ----------
export default function SeatingChart({ user, onSignOut }) {
  const localKey = userStorageKey(user.email);
  const persistedRef = useRef(loadPersistedState(localKey));

  const [periods, setPeriods] = useState(() => {
    const persistedPeriods = persistedRef.current?.periods;
    return Object.fromEntries(PERIODS.map((p) => [p, migratePeriodStudents(persistedPeriods?.[p] || defaultPeriodState())]));
  });
  const [activePeriod, setActivePeriod] = useState(() =>
    persistedRef.current?.activePeriod && PERIODS.includes(persistedRef.current.activePeriod)
      ? persistedRef.current.activePeriod
      : PERIODS[0]
  );
  const period = periods[activePeriod];
  const [driveSyncStatus, setDriveSyncStatus] = useState("loading"); // "loading" | "synced" | "offline" | "reauth"

  // Mirrors state to this device's local cache (keyed per signed-in
  // teacher, so a shared classroom computer can't mix up two teachers'
  // data) and to the teacher's Drive shortly after each change. Local
  // cache keeps refreshes snappy without waiting on a network round
  // trip; Drive is the cross-device source of truth.
  const saveTimeoutRef = useRef(null);
  useEffect(() => {
    // Skip until the initial Drive sync below has resolved — saving
    // here first would push this device's (possibly empty, possibly
    // stale-local-cache) starting state to Drive and could clobber
    // real data from another device before we've even read it.
    if (driveSyncStatus === "loading") return;
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => {
      savePersistedState({ periods, activePeriod }, localKey);
      saveAppStateToDrive({ periods, activePeriod })
        .then(() => setDriveSyncStatus((s) => (s === "reauth" || s === "offline" ? "synced" : s)))
        .catch((err) => {
          // A transient network failure shouldn't interrupt editing —
          // the local cache already has the latest state, and the next
          // successful save catches Drive up. An auth-scope failure is
          // different: it won't self-heal on retry, so surface it.
          if (isAuthScopeError(err)) setDriveSyncStatus("reauth");
        });
    }, 500);
    return () => clearTimeout(saveTimeoutRef.current);
  }, [periods, activePeriod, localKey, driveSyncStatus]);

  const [activeTab, setActiveTab] = useState("roster"); // roster | chart
  const [expandedStudentId, setExpandedStudentId] = useState(null);
  const [bulkText, setBulkText] = useState("");
  const [showBulk, setShowBulk] = useState(false);
  const [draggedStudent, setDraggedStudent] = useState(null);
  const [toast, setToast] = useState(null);
  const [rosterDragOver, setRosterDragOver] = useState(false);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveResult, setDriveResult] = useState(null);
  const [driveBusy, setDriveBusy] = useState(null); // "save" | null
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);
  const [showBackupPanel, setShowBackupPanel] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const fileInputRef = useRef(null);
  const rosterFileInputRef = useRef(null);
  const saveMenuRef = useRef(null);
  const notifMenuRef = useRef(null);

  useEffect(() => {
    if (!saveMenuOpen) return;
    const handleClickOutside = (e) => {
      if (saveMenuRef.current && !saveMenuRef.current.contains(e.target)) setSaveMenuOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [saveMenuOpen]);

  useEffect(() => {
    if (!notifOpen) return;
    const handleClickOutside = (e) => {
      if (notifMenuRef.current && !notifMenuRef.current.contains(e.target)) setNotifOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [notifOpen]);

  const notifications = useMemo(() => computeNotifications(periods, PERIODS), [periods]);

  // Update the active period's slice immutably. Accepts an object patch or a fn(prevPeriod) => patch
  const updatePeriod = useCallback(
    (patch) => {
      setPeriods((prev) => {
        const prevPeriod = prev[activePeriod];
        const resolved = typeof patch === "function" ? patch(prevPeriod) : patch;
        return { ...prev, [activePeriod]: { ...prevPeriod, ...resolved } };
      });
    },
    [activePeriod]
  );

  const seats = useMemo(() => {
    if (period.layoutType === "grid") return buildGrid(period.rows, period.cols);
    if (period.layoutType === "pods") return buildPods(period.numPods, period.perPod);
    if (period.layoutType === "pairs") return buildPairs(period.numPairs, period.pairCols);
    return [];
  }, [period.layoutType, period.rows, period.cols, period.numPods, period.perPod, period.numPairs, period.pairCols]);

  const showToast = useCallback((msg, tone = "sage") => {
    setToast({ msg, tone });
    setTimeout(() => setToast(null), 3200);
  }, []);

  const switchPeriod = (p) => {
    setActivePeriod(p);
    setActiveTab("roster");
    setExpandedStudentId(null);
    setDriveResult(null);
  };

  const addStudent = () => {
    const s = emptyStudent("");
    updatePeriod((p) => ({ students: [...p.students, s] }));
    setExpandedStudentId(s.id);
    setActiveTab("roster");
  };

  const updateStudent = (id, patch) => {
    updatePeriod((p) => ({
      students: p.students.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    }));
  };

  const removeStudent = (id) => {
    updatePeriod((p) => ({
      students: p.students
        .filter((s) => s.id !== id)
        .map((s) => ({
          ...s,
          friends: s.friends.filter((f) => f !== id),
          avoid: s.avoid.filter((a) => a !== id),
        })),
    }));
    updatePeriod((p) => {
      const next = { ...p.assignment };
      Object.keys(next).forEach((seatId) => {
        if (next[seatId] === id) delete next[seatId];
      });
      return { assignment: next };
    });
  };

  // Friends/avoid reference other students' IDs within the SAME period's
  // roster, so they stop meaning anything once a student moves to a
  // different roster — clear them on the moved student, and strip the
  // moved student's ID out of anyone else's list in the old period,
  // same cleanup removeStudent already does. Seat assignment is
  // necessarily period-specific, so it's dropped rather than carried
  // over. Everything else on the student record (notes, IEP status,
  // observation log, academic level, EL/vision/hearing) moves as-is.
  const moveStudentToPeriod = (studentId, targetPeriodName) => {
    if (targetPeriodName === activePeriod) return;
    const studentName = period.students.find((s) => s.id === studentId)?.name || "Student";
    setPeriods((prev) => {
      const sourcePeriod = prev[activePeriod];
      const student = sourcePeriod.students.find((s) => s.id === studentId);
      if (!student) return prev;

      const nextSourceAssignment = { ...sourcePeriod.assignment };
      Object.keys(nextSourceAssignment).forEach((seatId) => {
        if (nextSourceAssignment[seatId] === studentId) delete nextSourceAssignment[seatId];
      });
      const nextSourceStudents = sourcePeriod.students
        .filter((s) => s.id !== studentId)
        .map((s) => ({
          ...s,
          friends: s.friends.filter((f) => f !== studentId),
          avoid: s.avoid.filter((a) => a !== studentId),
        }));

      const targetPeriod = prev[targetPeriodName] || defaultPeriodState();
      const movedStudent = { ...student, friends: [], avoid: [] };

      return {
        ...prev,
        [activePeriod]: { ...sourcePeriod, students: nextSourceStudents, assignment: nextSourceAssignment },
        [targetPeriodName]: { ...targetPeriod, students: [...targetPeriod.students, movedStudent] },
      };
    });
    setActivePeriod(targetPeriodName);
    setActiveTab("roster");
    setExpandedStudentId(studentId);
    showToast(`Moved ${studentName} to ${targetPeriodName}. Seat assignment and pairings from the old period were reset.`);
  };

  const toggleRelation = (id, otherId, field) => {
    updatePeriod((p) => ({
      students: p.students.map((s) => {
        if (s.id !== id) return s;
        const has = s[field].includes(otherId);
        return {
          ...s,
          [field]: has ? s[field].filter((x) => x !== otherId) : [...s[field], otherId],
        };
      }),
    }));
  };

  const logObservation = (studentId, text, flagged) => {
    if (!text.trim()) return;
    const entry = {
      id: uid(),
      date: new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      text: text.trim(),
      flagged,
    };
    updatePeriod((p) => ({
      students: p.students.map((s) => {
        if (s.id !== studentId) return s;
        const nextLog = [entry, ...s.observationLog];
        const entryHtml = `<p><strong>[${entry.date}]</strong> ${escapeHtml(entry.text)}</p>`;
        const nextBehavior = flagged ? `${s.behaviorNotes}${entryHtml}` : s.behaviorNotes;
        return { ...s, observationLog: nextLog, behaviorNotes: nextBehavior };
      }),
    }));
    showToast(flagged ? "Observation logged and flagged for seating." : "Observation logged.");
  };

  const removeObservation = (studentId, obsId) => {
    updatePeriod((p) => ({
      students: p.students.map((s) =>
        s.id === studentId ? { ...s, observationLog: s.observationLog.filter((o) => o.id !== obsId) } : s
      ),
    }));
  };

  const handleBulkAdd = () => {
    const newStudents = parseBulkNames(bulkText);
    if (newStudents.length === 0) {
      showToast("No names found to add.", "clay");
      return;
    }
    updatePeriod((p) => ({ students: [...p.students, ...newStudents] }));
    setBulkText("");
    setShowBulk(false);
    showToast(`Added ${newStudents.length} student${newStudents.length > 1 ? "s" : ""} to ${activePeriod}.`);
  };

  // Re-uploading the same (or an updated) roster file for a period should
  // never remove or overwrite existing students — it only adds names that
  // aren't already on the roster (matched case-insensitively), and reports
  // the delta so the teacher knows what actually changed.
  const addImportedStudents = (parsedStudents, sourceName, extraNote = "") => {
    if (parsedStudents.length === 0) {
      showToast(`Couldn't find any names in ${sourceName}.`, "clay");
      return { added: 0, duplicates: 0 };
    }
    const existingNames = new Set(period.students.map((s) => s.name.trim().toLowerCase()));
    const newStudents = parsedStudents.filter((s) => !existingNames.has(s.name.trim().toLowerCase()));
    const duplicates = parsedStudents.length - newStudents.length;

    if (newStudents.length === 0) {
      showToast(`Everyone in ${sourceName} is already on the ${activePeriod} roster — nothing new to add.`, "sage");
      return { added: 0, duplicates };
    }

    updatePeriod((p) => ({ students: [...p.students, ...newStudents] }));
    const dupeNote = duplicates > 0 ? ` ${duplicates} already on the roster ${duplicates > 1 ? "were" : "was"} left unchanged.` : "";
    showToast(
      `Added ${newStudents.length} new student${newStudents.length > 1 ? "s" : ""} from ${sourceName} to ${activePeriod}.${dupeNote}${extraNote}`
    );
    return { added: newStudents.length, duplicates };
  };

  // Merges parsed CSV rows into their target periods. If the CSV has a
  // Period column (our own multi-period export), each row is routed to
  // the matching period regardless of which tab is currently open;
  // otherwise every row targets the currently active period, matching
  // the plain-name-list behavior. Existing students (matched by name,
  // case-insensitive) are left untouched — only new names are added —
  // and friends/avoid name references are resolved against the full
  // (existing + newly added) roster of each affected period.
  const importRosterRows = (rows, hasPeriodColumn) => {
    if (rows.length === 0) return { totalAdded: 0, totalDuplicates: 0, skippedPeriods: [] };

    const groups = {};
    const skippedPeriods = new Set();
    for (const row of rows) {
      let targetPeriod = activePeriod;
      if (hasPeriodColumn) {
        const match = PERIODS.find((p) => p.toLowerCase() === (row.period || "").toLowerCase());
        if (!match) {
          if (row.period) skippedPeriods.add(row.period);
          continue;
        }
        targetPeriod = match;
      }
      (groups[targetPeriod] ||= []).push(row);
    }

    let totalAdded = 0;
    let totalDuplicates = 0;

    setPeriods((prev) => {
      const next = { ...prev };
      for (const [periodName, periodRows] of Object.entries(groups)) {
        const existing = next[periodName] || defaultPeriodState();
        const existingNames = new Set(existing.students.map((s) => s.name.trim().toLowerCase()));
        const newStudents = [];
        for (const row of periodRows) {
          const key = row.name.trim().toLowerCase();
          if (existingNames.has(key)) {
            totalDuplicates++;
            continue;
          }
          const s = emptyStudent(row.name);
          if (row.academicLevel) s.academicLevel = row.academicLevel;
          if (row.el !== undefined) s.el = row.el;
          if (row.elLevel) s.elLevel = row.elLevel;
          if (row.vision !== undefined) s.vision = row.vision;
          if (row.hearing !== undefined) s.hearing = row.hearing;
          if (row.hasIep !== undefined) s.hasIep = row.hasIep;
          if (row.iep) s.iep = row.iep;
          if (row.behaviorNotes) s.behaviorNotes = row.behaviorNotes;
          s._pendingFriendNames = row.friendNames || [];
          s._pendingAvoidNames = row.avoidNames || [];
          newStudents.push(s);
          existingNames.add(key);
        }
        totalAdded += newStudents.length;
        const mergedStudents = [...existing.students, ...newStudents];

        const idByName = Object.fromEntries(mergedStudents.map((s) => [s.name.trim().toLowerCase(), s.id]));
        const resolvedStudents = mergedStudents.map((s) => {
          if (!s._pendingFriendNames && !s._pendingAvoidNames) return s;
          const resolvedFriends = (s._pendingFriendNames || [])
            .map((n) => idByName[n.trim().toLowerCase()])
            .filter(Boolean);
          const resolvedAvoid = (s._pendingAvoidNames || [])
            .map((n) => idByName[n.trim().toLowerCase()])
            .filter(Boolean);
          const { _pendingFriendNames, _pendingAvoidNames, ...rest } = s;
          return {
            ...rest,
            friends: [...new Set([...rest.friends, ...resolvedFriends])],
            avoid: [...new Set([...rest.avoid, ...resolvedAvoid])],
          };
        });

        next[periodName] = { ...existing, students: resolvedStudents };
      }
      return next;
    });

    return { totalAdded, totalDuplicates, skippedPeriods: [...skippedPeriods] };
  };

  const reportRosterImport = ({ totalAdded, totalDuplicates, skippedPeriods }, sourceName) => {
    if (totalAdded === 0 && totalDuplicates === 0 && skippedPeriods.length === 0) {
      showToast(`Couldn't find any names in ${sourceName}.`, "clay");
      return;
    }
    const parts = [`Added ${totalAdded} new student${totalAdded !== 1 ? "s" : ""} from ${sourceName}.`];
    if (totalDuplicates > 0) {
      parts.push(`${totalDuplicates} already on the roster ${totalDuplicates > 1 ? "were" : "was"} left unchanged.`);
    }
    if (skippedPeriods.length > 0) {
      parts.push(`Skipped rows for unrecognized period${skippedPeriods.length > 1 ? "s" : ""}: ${skippedPeriods.join(", ")}.`);
    }
    showToast(parts.join(" "), totalAdded > 0 ? "sage" : "clay");
  };

  const handleRosterFile = (file) => {
    if (!file) return;
    const lowerName = file.name.toLowerCase();
    const isPdf = lowerName.endsWith(".pdf");
    const isCsv = lowerName.endsWith(".csv");
    if (!isPdf && !isCsv && !lowerName.endsWith(".txt")) {
      showToast("Please upload a .csv, .txt, or .pdf file of student names.", "clay");
      return;
    }

    const reader = new FileReader();
    if (isPdf) {
      reader.onload = async (evt) => {
        try {
          const text = await extractTextFromPdf(evt.target.result);
          addImportedStudents(
            parsePdfRosterText(text),
            file.name,
            " PDF layout can affect accuracy — please review the roster."
          );
        } catch {
          showToast("Couldn't read that PDF — it may be a scanned image rather than real text.", "clay");
        }
      };
      reader.readAsArrayBuffer(file);
    } else if (isCsv) {
      reader.onload = (evt) => {
        const { rows, hasPeriodColumn } = parseRosterCsv(evt.target.result);
        reportRosterImport(importRosterRows(rows, hasPeriodColumn), file.name);
      };
      reader.readAsText(file);
    } else {
      reader.onload = (evt) => addImportedStudents(parseRosterFile(evt.target.result, file.name), file.name);
      reader.readAsText(file);
    }
  };

  // Opens Google's file picker so the teacher can choose a Sheet, Doc, CSV,
  // text, or PDF roster from their own Drive; parsed the same way an
  // uploaded file would be.
  const handleDriveImport = async () => {
    setDriveLoading(true);
    setDriveResult(null);
    try {
      const picked = await pickRosterFileFromDrive();
      if (!picked) return; // teacher cancelled the picker

      if (picked.mimeType === "application/pdf") {
        const text = await extractTextFromPdf(picked.arrayBuffer);
        const { added, duplicates } = addImportedStudents(
          parsePdfRosterText(text),
          `"${picked.name}"`,
          " PDF layout can affect accuracy — please review the roster."
        );
        setDriveResult({ fileName: picked.name, count: added, duplicates });
      } else if (picked.mimeType === "text/csv") {
        const text = new TextDecoder().decode(picked.arrayBuffer);
        const { rows, hasPeriodColumn } = parseRosterCsv(text);
        const summary = importRosterRows(rows, hasPeriodColumn);
        reportRosterImport(summary, `"${picked.name}"`);
        setDriveResult({ fileName: picked.name, count: summary.totalAdded, duplicates: summary.totalDuplicates });
      } else {
        const text = new TextDecoder().decode(picked.arrayBuffer);
        const { added, duplicates } = addImportedStudents(parseRosterFile(text, picked.name), `"${picked.name}"`);
        setDriveResult({ fileName: picked.name, count: added, duplicates });
      }
    } catch (err) {
      showToast(err.message || "Couldn't import from Drive — try again.", "clay");
    } finally {
      setDriveLoading(false);
    }
  };

  const handleGenerate = () => {
    if (period.students.length === 0) {
      showToast("Add students to the roster first.", "clay");
      return;
    }
    if (seats.length < period.students.length) {
      showToast(`Only ${seats.length} seats for ${period.students.length} students — add more seats.`, "clay");
    }
    const result = generateSeatingChart(period.students, seats, period.options);
    updatePeriod({ assignment: result.assignment, violations: result.violations, hasGenerated: true });
    setActiveTab("chart");
    if (result.violations.length === 0) {
      showToast("Seating chart generated — no avoid-pairs seated together.");
    } else {
      showToast(
        `Generated with ${result.violations.length} unavoidable conflict${result.violations.length > 1 ? "s" : ""} — see notes below the chart.`,
        "clay"
      );
    }
  };

  const buildExportData = () => ({ periods, activePeriod, savedAt: new Date().toISOString() });

  const applyImportedData = (data) => {
    if (data.periods) {
      // ensure every expected period key exists, migrate missing ones
      const merged = Object.fromEntries(PERIODS.map((p) => [p, migratePeriodStudents(data.periods[p] || defaultPeriodState())]));
      setPeriods(merged);
    }
    if (data.activePeriod && PERIODS.includes(data.activePeriod)) setActivePeriod(data.activePeriod);
  };

  // On sign-in, pull the authoritative copy from Drive (the cross-device
  // source of truth). If Drive has nothing yet and this browser still
  // has data under the old pre-account storage key, adopt it as this
  // teacher's starting data and push it up — a one-time migration so
  // work from before accounts existed isn't stranded behind the new
  // sign-in wall. Runs once per sign-in session (App.jsx mounts a fresh
  // SeatingChart on each sign-in).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const remote = await loadAppStateFromDrive();
        if (cancelled) return;
        if (remote?.periods) {
          applyImportedData(remote);
        } else {
          const legacy = loadPersistedState(LEGACY_STORAGE_KEY);
          if (legacy?.periods) {
            applyImportedData(legacy);
            showToast("Found your previous data on this device — copied it to your account.");
            await saveAppStateToDrive(legacy);
          }
        }
        if (!cancelled) setDriveSyncStatus("synced");
      } catch (err) {
        if (!cancelled) {
          if (isAuthScopeError(err)) {
            setDriveSyncStatus("reauth");
            showToast("Signed in, but Drive access wasn't granted — click \"Reconnect Drive\" to fix this.", "clay");
          } else {
            setDriveSyncStatus("offline");
            showToast(err.message || "Couldn't reach Google Drive — working from this device's local copy for now.", "clay");
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Full-fidelity JSON backup (every period's roster, room layout, seat
  // assignments, and notes) — the only format that can hold seating
  // charts, since CSV is roster-only. Tucked into "Advanced backup"
  // rather than a prominent button: day-to-day persistence is automatic
  // (localStorage) or via the CSV export, this is the durable/portable
  // fallback if local storage is ever lost.
  const handleBackupExport = () => {
    const blob = new Blob([JSON.stringify(buildExportData(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `teacher_connect-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleBackupImport = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        applyImportedData(JSON.parse(evt.target.result));
        showToast("Full backup restored — all periods, room layouts, and seating charts.");
      } catch {
        showToast("Couldn't read that file — expecting a backup previously downloaded from this app.", "clay");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  // Explicit save button: writes immediately (the same state is also
  // auto-saved shortly after every change) and confirms with a toast,
  // since a silent-only auto-save can leave a teacher unsure whether
  // her edits actually stuck.
  const handleSaveNow = async () => {
    savePersistedState({ periods, activePeriod }, localKey);
    try {
      await saveAppStateToDrive({ periods, activePeriod });
      setDriveSyncStatus((s) => (s === "reauth" || s === "offline" ? "synced" : s));
      showToast("Saved.");
    } catch (err) {
      if (isAuthScopeError(err)) setDriveSyncStatus("reauth");
      showToast(err.message || "Saved on this device, but couldn't reach Google Drive.", "clay");
    }
  };

  // Re-requests interactive consent (a token that silently lost or
  // never had Drive access can't fix itself) and retries a Drive save
  // immediately so the teacher gets confirmation it actually worked.
  const handleReconnectDrive = async () => {
    try {
      await requestInteractiveSignIn();
      await saveAppStateToDrive({ periods, activePeriod });
      setDriveSyncStatus("synced");
      showToast("Reconnected to Google Drive.");
    } catch (err) {
      showToast(err.message || "Couldn't reconnect to Google Drive — please try again.", "clay");
    }
  };

  const handleExportCsv = () => {
    const csv = buildRosterCsv(periods, PERIODS);
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `teacher_connect-roster-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleExportCsvToDrive = async () => {
    setDriveBusy("save");
    try {
      await exportRosterSheetToDrive(DRIVE_SHEET_FILENAME, buildRosterCsv(periods, PERIODS));
      showToast("Roster exported to Google Drive as a Sheet.");
    } catch (err) {
      showToast(err.message || "Couldn't export to Google Drive.", "clay");
    } finally {
      setDriveBusy(null);
    }
  };

  const handleDrop = (seatId) => {
    if (!draggedStudent) return;
    updatePeriod((p) => {
      const next = { ...p.assignment };
      const fromSeat = Object.keys(next).find((sid) => next[sid] === draggedStudent);
      const displaced = next[seatId];
      if (fromSeat) next[fromSeat] = displaced || undefined;
      if (!displaced && fromSeat) delete next[fromSeat];
      next[seatId] = draggedStudent;
      return { assignment: next };
    });
    setDraggedStudent(null);
  };

  const unseated = period.students.filter((s) => !Object.values(period.assignment).includes(s.id));
  const studentById = Object.fromEntries(period.students.map((s) => [s.id, s]));

  const flagCounts = {
    iep: period.students.filter((s) => s.hasIep).length,
    el: period.students.filter((s) => s.el).length,
    behavior: period.students.filter((s) => hasTextContent(s.behaviorNotes)).length,
    vision: period.students.filter((s) => s.vision).length,
    hearing: period.students.filter((s) => s.hearing).length,
  };

  return (
    <div style={{ minHeight: "100vh", background: T.paper, fontFamily: "'Iowan Old Style','Georgia',serif", color: T.ink }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap');
        * { box-sizing: border-box; }
        body { margin: 0; }
        .serif { font-family: 'Fraunces', Georgia, serif; }
        .sans { font-family: 'Inter', system-ui, sans-serif; }
        button { font-family: 'Inter', system-ui, sans-serif; cursor: pointer; }
        input, textarea, select { font-family: 'Inter', system-ui, sans-serif; }
        ::-webkit-scrollbar { width: 8px; height: 8px; }
        ::-webkit-scrollbar-thumb { background: ${T.line}; border-radius: 4px; }
        .seat { transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease; }
        .seat:hover { transform: translateY(-2px); }
        .fade-in { animation: fadeIn 0.35s ease; }
        @keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
        .spin { animation: spin 0.8s linear infinite; }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .tab-underline { position: relative; }
        .tab-underline::after {
          content: ''; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px;
          background: ${T.brass}; transform: scaleX(0); transition: transform 0.2s ease;
        }
        .tab-active::after { transform: scaleX(1); }
        input[type="checkbox"] { accent-color: ${T.brass}; }
        .chip { transition: all 0.15s ease; }
        .rte-content .ProseMirror { padding: 8px 10px; font-size: 13px; color: ${T.ink}; min-height: 60px; outline: none; }
        .rte-content .ProseMirror p { margin: 0 0 6px; }
        .rte-content .ProseMirror ul { margin: 0 0 6px; padding-left: 20px; }
        .rte-content .ProseMirror p.is-editor-empty:first-child::before {
          content: attr(data-placeholder); float: left; height: 0; pointer-events: none; color: #A89F8C;
        }
        @media (prefers-reduced-motion: reduce) {
          .seat, .fade-in, .chip { animation: none !important; transition: none !important; }
        }
      `}</style>

      {/* ---------- Header ---------- */}
      <header style={{ borderBottom: `1px solid ${T.line}`, background: T.paper, position: "sticky", top: 0, zIndex: 20 }}>
        <div style={{ maxWidth: 1180, margin: "0 auto", padding: "20px 24px 0", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div className="sans" style={{ fontSize: 11, letterSpacing: "0.14em", textTransform: "uppercase", color: T.brass, fontWeight: 600, marginBottom: 2 }}>
              Roster &amp; Room
            </div>
            <h1 className="serif" style={{ margin: 0, fontSize: 28, fontWeight: 600, letterSpacing: "-0.01em" }}>
              Seating Intelligence
            </h1>
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <div ref={notifMenuRef} style={{ position: "relative", display: "flex" }}>
              <button
                onClick={() => setNotifOpen((v) => !v)}
                className="sans"
                style={{ ...btnGhost, position: "relative" }}
                aria-label="Notifications"
                title="Notifications"
              >
                <Bell size={14} />
                {notifications.length > 0 && (
                  <span
                    className="sans"
                    style={{
                      position: "absolute", top: -5, right: -5, minWidth: 15, height: 15, padding: "0 3px",
                      borderRadius: 8, background: T.clay, color: "#fff", fontSize: 9.5, fontWeight: 700,
                      display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1,
                    }}
                  >
                    {notifications.length}
                  </span>
                )}
              </button>
              {notifOpen && (
                <div
                  className="fade-in sans"
                  style={{
                    position: "absolute", top: "calc(100% + 6px)", right: 0, width: 300, maxHeight: 340, overflowY: "auto",
                    background: T.paper, border: `1px solid ${T.line}`, borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.1)", zIndex: 30,
                  }}
                >
                  <div style={{ padding: "10px 14px", borderBottom: `1px solid ${T.line}`, fontSize: 12, fontWeight: 700, color: T.ink }}>
                    Notifications
                  </div>
                  {notifications.length === 0 ? (
                    <div style={{ padding: "16px 14px", fontSize: 12.5, color: "#8A8272" }}>You're all caught up.</div>
                  ) : (
                    notifications.map((n) => (
                      <button
                        key={n.id}
                        onClick={() => {
                          setActivePeriod(n.periodName);
                          setExpandedStudentId(n.studentId);
                          setNotifOpen(false);
                        }}
                        style={{
                          display: "block", width: "100%", textAlign: "left", padding: "10px 14px", fontSize: 12.5,
                          color: T.graphite, background: "none", border: "none", borderBottom: `1px solid ${T.line}`,
                        }}
                      >
                        {n.message}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <div className="sans" style={{ display: "flex", alignItems: "center", gap: 8, marginRight: 4 }}>
              {user.picture ? (
                <img
                  src={user.picture}
                  alt=""
                  referrerPolicy="no-referrer"
                  style={{ width: 26, height: 26, borderRadius: "50%" }}
                />
              ) : (
                <div
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: "50%",
                    background: T.brassSoft,
                    color: "#7A5A18",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  {(user.name || user.email || "?").charAt(0).toUpperCase()}
                </div>
              )}
              <span style={{ fontSize: 12.5, color: T.graphite, fontWeight: 600 }}>{user.name || user.email}</span>
              {driveSyncStatus === "offline" && (
                <span
                  title="Couldn't reach Google Drive — changes are only saved on this device for now"
                  style={{ fontSize: 10.5, color: T.clay, fontWeight: 700 }}
                >
                  offline
                </span>
              )}
            </div>
            {driveSyncStatus === "reauth" && (
              <button
                onClick={handleReconnectDrive}
                className="sans"
                title="Signed in, but Drive access wasn't granted — reconnect to enable saving to Drive"
                style={{ ...btnGhost, color: T.clay, borderColor: T.clay }}
              >
                <CloudUpload size={14} /> Reconnect Drive
              </button>
            )}
            <button onClick={onSignOut} className="sans" style={btnGhost} aria-label="Sign out">
              <LogOut size={14} />
            </button>
            <div ref={saveMenuRef} style={{ position: "relative", display: "flex" }}>
              <button
                onClick={handleSaveNow}
                className="sans"
                style={{ ...btnGhost, borderTopRightRadius: 0, borderBottomRightRadius: 0, borderRight: "none" }}
              >
                <Download size={15} /> Save
              </button>
              <button
                onClick={() => setSaveMenuOpen((v) => !v)}
                aria-label="More save options"
                className="sans"
                style={{ ...btnGhost, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, padding: "8px 9px" }}
              >
                <ChevronDown size={13} />
              </button>
              {saveMenuOpen && (
                <div
                  className="fade-in"
                  style={{
                    position: "absolute",
                    top: "calc(100% + 6px)",
                    right: 0,
                    background: T.paper,
                    border: `1px solid ${T.line}`,
                    borderRadius: 9,
                    boxShadow: "0 10px 28px rgba(0,0,0,0.14)",
                    zIndex: 30,
                    minWidth: 210,
                    overflow: "hidden",
                  }}
                >
                  <button
                    onClick={() => {
                      handleExportCsv();
                      setSaveMenuOpen(false);
                    }}
                    className="sans"
                    style={saveMenuItemStyle}
                  >
                    <Download size={14} /> Export as CSV
                  </button>
                  <button
                    onClick={() => {
                      handleExportCsvToDrive();
                      setSaveMenuOpen(false);
                    }}
                    disabled={driveBusy !== null}
                    className="sans"
                    style={{ ...saveMenuItemStyle, opacity: driveBusy !== null ? 0.6 : 1 }}
                  >
                    <CloudUpload size={14} /> {driveBusy === "save" ? "Exporting…" : "Export to Drive"}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        <div style={{ maxWidth: 1180, margin: "0 auto", padding: "4px 24px 0", display: "flex", justifyContent: "flex-end" }}>
          <button
            onClick={() => setShowBackupPanel((v) => !v)}
            className="sans"
            style={{ background: "none", border: "none", color: "#A89F8C", fontSize: 11, cursor: "pointer", padding: "2px 4px" }}
          >
            Advanced backup {showBackupPanel ? "▴" : "▾"}
          </button>
        </div>
        {showBackupPanel && (
          <div
            className="fade-in"
            style={{ maxWidth: 1180, margin: "0 auto", padding: "2px 24px 10px", display: "flex", gap: 16, justifyContent: "flex-end", alignItems: "center" }}
          >
            <span className="sans" style={{ fontSize: 11, color: "#A89F8C" }}>
              Full backup includes room layouts &amp; seating charts (CSV export doesn't) —
            </span>
            <label
              htmlFor="backup-restore-input"
              className="sans"
              style={{ fontSize: 11.5, color: T.graphite, textDecoration: "underline", cursor: "pointer" }}
            >
              Restore backup (.json)
            </label>
            <input
              id="backup-restore-input"
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleBackupImport}
              style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
            />
            <button
              onClick={handleBackupExport}
              className="sans"
              style={{ background: "none", border: "none", padding: 0, fontSize: 11.5, color: T.graphite, textDecoration: "underline", cursor: "pointer" }}
            >
              Download backup (.json)
            </button>
          </div>
        )}

        {/* Period tabs */}
        <div style={{ maxWidth: 1180, margin: "0 auto", padding: "16px 24px 0", display: "flex", gap: 8, flexWrap: "wrap" }}>
          {PERIODS.map((p) => {
            const active = p === activePeriod;
            const count = periods[p].students.length;
            return (
              <button
                key={p}
                onClick={() => switchPeriod(p)}
                className="sans"
                style={{
                  padding: "7px 14px",
                  borderRadius: 20,
                  fontSize: 12.5,
                  fontWeight: 700,
                  border: `1px solid ${active ? T.ink : T.line}`,
                  background: active ? T.ink : "transparent",
                  color: active ? T.paper : T.graphite,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                {p}
                {count > 0 && (
                  <span
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: active ? T.paper : T.brass,
                      opacity: active ? 0.85 : 1,
                    }}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Roster / Chart tabs */}
        <div style={{ maxWidth: 1180, margin: "0 auto", padding: "10px 24px 0", display: "flex", gap: 28 }}>
          {[
            { id: "roster", label: `Roster (${period.students.length})` },
            { id: "chart", label: "Seating Chart" },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setActiveTab(t.id)}
              className={`sans tab-underline ${activeTab === t.id ? "tab-active" : ""}`}
              style={{
                background: "none",
                border: "none",
                padding: "10px 2px 14px 2px",
                fontSize: 14.5,
                fontWeight: 600,
                color: activeTab === t.id ? T.ink : "#8A8272",
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>

      <main style={{ maxWidth: 1180, margin: "0 auto", padding: "28px 24px 80px" }}>
        {activeTab === "roster" && (
          <RosterView
            activePeriod={activePeriod}
            students={period.students}
            periodNotes={period.periodNotes}
            setPeriodNotes={(text) => updatePeriod({ periodNotes: text })}
            addStudent={addStudent}
            updateStudent={updateStudent}
            showToast={showToast}
            removeStudent={removeStudent}
            toggleRelation={toggleRelation}
            moveStudentToPeriod={moveStudentToPeriod}
            logObservation={logObservation}
            removeObservation={removeObservation}
            expandedStudentId={expandedStudentId}
            setExpandedStudentId={setExpandedStudentId}
            bulkText={bulkText}
            setBulkText={setBulkText}
            showBulk={showBulk}
            setShowBulk={setShowBulk}
            handleBulkAdd={handleBulkAdd}
            flagCounts={flagCounts}
            handleRosterFile={handleRosterFile}
            rosterFileInputRef={rosterFileInputRef}
            rosterDragOver={rosterDragOver}
            setRosterDragOver={setRosterDragOver}
            driveLoading={driveLoading}
            driveResult={driveResult}
            handleDriveImport={handleDriveImport}
          />
        )}

        {activeTab === "chart" && (
          <ChartView
            students={period.students}
            layoutType={period.layoutType}
            setLayoutType={(v) => updatePeriod({ layoutType: v })}
            rows={period.rows}
            setRows={(v) => updatePeriod({ rows: v })}
            cols={period.cols}
            setCols={(v) => updatePeriod({ cols: v })}
            numPods={period.numPods}
            setNumPods={(v) => updatePeriod({ numPods: v })}
            perPod={period.perPod}
            setPerPod={(v) => updatePeriod({ perPod: v })}
            numPairs={period.numPairs}
            setNumPairs={(v) => updatePeriod({ numPairs: v })}
            pairCols={period.pairCols}
            setPairCols={(v) => updatePeriod({ pairCols: v })}
            options={period.options}
            setOptions={(fnOrObj) =>
              updatePeriod((p) => ({
                options: typeof fnOrObj === "function" ? fnOrObj(p.options) : fnOrObj,
              }))
            }
            seats={seats}
            assignment={period.assignment}
            violations={period.violations}
            hasGenerated={period.hasGenerated}
            handleGenerate={handleGenerate}
            studentById={studentById}
            unseated={unseated}
            draggedStudent={draggedStudent}
            setDraggedStudent={setDraggedStudent}
            handleDrop={handleDrop}
          />
        )}
      </main>

      {toast && (
        <div
          className="fade-in sans"
          style={{
            position: "fixed",
            bottom: 24,
            left: "50%",
            transform: "translateX(-50%)",
            background: toast.tone === "clay" ? T.clay : T.slate,
            color: T.paper,
            padding: "12px 20px",
            borderRadius: 8,
            fontSize: 13.5,
            fontWeight: 500,
            boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
            maxWidth: 480,
            textAlign: "center",
            zIndex: 100,
          }}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}

const btnGhost = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  background: "transparent",
  border: `1px solid ${T.line}`,
  borderRadius: 7,
  padding: "8px 14px",
  fontSize: 13.5,
  fontWeight: 600,
  color: T.graphite,
};

const btnPrimary = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  background: T.ink,
  border: "none",
  borderRadius: 7,
  padding: "11px 18px",
  fontSize: 14,
  fontWeight: 700,
  color: T.paper,
};

const saveMenuItemStyle = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
  background: "none",
  border: "none",
  borderBottom: `1px solid ${T.line}`,
  padding: "10px 14px",
  fontSize: 13,
  fontWeight: 600,
  color: T.graphite,
  textAlign: "left",
  cursor: "pointer",
};

// ================= Roster View =================
function RosterView({
  activePeriod,
  students,
  periodNotes,
  setPeriodNotes,
  addStudent,
  updateStudent,
  showToast,
  removeStudent,
  toggleRelation,
  moveStudentToPeriod,
  logObservation,
  removeObservation,
  expandedStudentId,
  setExpandedStudentId,
  bulkText,
  setBulkText,
  showBulk,
  setShowBulk,
  handleBulkAdd,
  flagCounts,
  handleRosterFile,
  rosterFileInputRef,
  rosterDragOver,
  setRosterDragOver,
  driveLoading,
  driveResult,
  handleDriveImport,
}) {
  return (
    <div className="fade-in">
      {/* Period notes */}
      <div style={{ border: `1px solid ${T.line}`, borderRadius: 10, padding: "12px 16px", background: T.paperDim, marginBottom: 18 }}>
        <div className="sans" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, fontWeight: 700, color: "#6B6455", marginBottom: 6, letterSpacing: "0.03em" }}>
          <StickyNote size={13} color={T.brass} /> {activePeriod.toUpperCase()} NOTES
        </div>
        <textarea
          value={periodNotes}
          onChange={(e) => setPeriodNotes(e.target.value)}
          placeholder="General notes about this class — pacing, group dynamics, what worked last time..."
          className="sans"
          style={{ ...inputStyle, minHeight: 44, resize: "vertical", border: "none", background: "transparent", padding: "2px 0" }}
        />
      </div>

      {/* Summary strip */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 22 }}>
        <SummaryChip icon={<FileText size={13} />} label="IEP" count={flagCounts.iep} />
        <SummaryChip icon={<Languages size={13} />} label="EL" count={flagCounts.el} />
        <SummaryChip icon={<AlertTriangle size={13} />} label="Behavior notes" count={flagCounts.behavior} />
        <SummaryChip icon={<Eye size={13} />} label="Vision" count={flagCounts.vision} />
        <SummaryChip icon={<Ear size={13} />} label="Hearing" count={flagCounts.hearing} />
      </div>

      {/* Upload zone — drop a CSV/TXT/PDF roster, or click to browse via native label-for-input */}
      <label
        htmlFor="roster-file-input"
        onDragOver={(e) => {
          e.preventDefault();
          setRosterDragOver(true);
        }}
        onDragLeave={() => setRosterDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setRosterDragOver(false);
          const file = e.dataTransfer.files?.[0];
          handleRosterFile(file);
        }}
        className="sans"
        style={{
          display: "block",
          border: `1.5px dashed ${rosterDragOver ? T.brass : T.line}`,
          borderRadius: 12,
          padding: "28px 20px",
          textAlign: "center",
          background: rosterDragOver ? T.brassSoft : T.paperDim,
          cursor: "pointer",
          marginBottom: 6,
          transition: "background 0.15s ease, border-color 0.15s ease",
        }}
      >
        <Upload size={22} color={T.brass} style={{ marginBottom: 8 }} />
        <div style={{ fontSize: 14.5, fontWeight: 700, color: T.ink, marginBottom: 3 }}>
          Upload {activePeriod}'s roster
        </div>
        <div style={{ fontSize: 12.5, color: "#8A8272" }}>
          Drop a .csv, .txt, or .pdf file here, or click to browse — one student per row
          <br />
          PDF text is extracted automatically; scanned/image-only PDFs can't be read.
        </div>
        <input
          id="roster-file-input"
          ref={rosterFileInputRef}
          type="file"
          accept=".csv,.txt,.pdf,text/csv,text/plain,application/pdf"
          onChange={(e) => {
            handleRosterFile(e.target.files?.[0]);
            e.target.value = "";
          }}
          style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
        />
      </label>
      <div className="sans" style={{ fontSize: 11.5, color: "#A89F8C", marginBottom: 18, textAlign: "center" }}>
        If the file dialog doesn't open on click, use "Paste names instead" below — it always works.
      </div>

      {/* Google Drive import */}
      <div style={{ border: `1px solid ${T.line}`, borderRadius: 12, padding: "16px 18px", background: T.paperDim, marginBottom: 18 }}>
        <div className="sans" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 700, color: T.ink, marginBottom: 10 }}>
          <Cloud size={16} color={T.brass} /> Import from Google Drive
        </div>
        <button
          onClick={handleDriveImport}
          disabled={driveLoading}
          className="sans"
          style={{
            ...btnGhost,
            background: driveLoading ? T.paperDim : T.paper,
            opacity: driveLoading ? 0.7 : 1,
            whiteSpace: "nowrap",
          }}
        >
          {driveLoading ? <Loader2 size={14} className="spin" /> : <Cloud size={14} />}
          {driveLoading ? "Opening Drive…" : "Choose a roster file from Drive"}
        </button>
        <div className="sans" style={{ fontSize: 11.5, color: "#A89F8C", marginTop: 8 }}>
          Opens Google's file picker so you can select a Sheet, Doc, CSV, text, or PDF roster from your Drive (including files others shared with you) — names are pulled in the same way as an uploaded file, into {activePeriod}.
        </div>
        {driveResult && (
          <div className="sans fade-in" style={{ fontSize: 12, color: T.sage, marginTop: 8, fontWeight: 600 }}>
            Imported {driveResult.count} new student{driveResult.count !== 1 ? "s" : ""} from "{driveResult.fileName}"
            {driveResult.duplicates > 0 ? ` (${driveResult.duplicates} already on the roster, skipped)` : ""}.
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 10, marginBottom: 18, flexWrap: "wrap" }}>
        <button onClick={addStudent} className="sans" style={btnPrimary}>
          <Plus size={16} /> Add student
        </button>
        <button onClick={() => setShowBulk((v) => !v)} className="sans" style={btnGhost}>
          <Users size={15} /> Paste names instead
        </button>
      </div>

      {showBulk && (
        <div className="fade-in" style={{ marginBottom: 22, background: T.paperDim, border: `1px solid ${T.line}`, borderRadius: 10, padding: 16 }}>
          <div className="sans" style={{ fontSize: 12.5, color: "#6B6455", marginBottom: 8 }}>
            Paste one name per line (or comma-separated) into {activePeriod}. You can fill in IEP, EL, and pairing details after.
          </div>
          <textarea
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
            placeholder={"Maria Gonzalez\nJamal Whitfield\nEthan Park\n..."}
            className="sans"
            style={{
              width: "100%",
              minHeight: 110,
              border: `1px solid ${T.line}`,
              borderRadius: 8,
              padding: 12,
              fontSize: 13.5,
              resize: "vertical",
              background: T.paper,
              color: T.ink,
            }}
          />
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button onClick={handleBulkAdd} className="sans" style={{ ...btnPrimary, padding: "8px 16px" }}>
              Add to roster
            </button>
            <button onClick={() => setShowBulk(false)} className="sans" style={btnGhost}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {students.length === 0 ? (
        <EmptyRoster addStudent={addStudent} setShowBulk={setShowBulk} activePeriod={activePeriod} />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {students.map((s) => (
            <StudentCard
              key={s.id}
              student={s}
              allStudents={students}
              updateStudent={updateStudent}
              showToast={showToast}
              removeStudent={removeStudent}
              toggleRelation={toggleRelation}
              moveStudentToPeriod={moveStudentToPeriod}
              activePeriod={activePeriod}
              logObservation={logObservation}
              removeObservation={removeObservation}
              expanded={expandedStudentId === s.id}
              setExpanded={() => setExpandedStudentId(expandedStudentId === s.id ? null : s.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyRoster({ addStudent, setShowBulk, activePeriod }) {
  return (
    <div style={{ border: `1.5px dashed ${T.line}`, borderRadius: 12, padding: "56px 24px", textAlign: "center", background: T.paperDim }}>
      <Grid3x3 size={28} color={T.brass} style={{ marginBottom: 12 }} />
      <div className="serif" style={{ fontSize: 19, fontWeight: 600, marginBottom: 6 }}>
        No students in {activePeriod} yet
      </div>
      <div className="sans" style={{ fontSize: 13.5, color: "#8A8272", marginBottom: 18, maxWidth: 380, marginLeft: "auto", marginRight: "auto" }}>
        Add students one at a time with full details, or paste a class list to get everyone in fast.
      </div>
      <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
        <button onClick={addStudent} className="sans" style={btnPrimary}>
          <Plus size={16} /> Add one student
        </button>
        <button onClick={() => setShowBulk(true)} className="sans" style={btnGhost}>
          Paste a class list
        </button>
      </div>
    </div>
  );
}

function SummaryChip({ icon, label, count }) {
  return (
    <div
      className="sans"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        border: `1px solid ${T.line}`,
        borderRadius: 20,
        padding: "6px 12px",
        fontSize: 12.5,
        fontWeight: 600,
        color: T.graphite,
        background: T.paper,
      }}
    >
      {icon}
      {label}
      <span style={{ color: T.brass, fontWeight: 700 }}>{count}</span>
    </div>
  );
}

function StudentCard({ student, allStudents, updateStudent, showToast, removeStudent, toggleRelation, moveStudentToPeriod, activePeriod, logObservation, removeObservation, expanded, setExpanded }) {
  const otherPeriods = PERIODS.filter((p) => p !== activePeriod);
  const [movePeriod, setMovePeriod] = useState(otherPeriods[0] || "");
  const others = allStudents.filter((s) => s.id !== student.id);
  const [obsText, setObsText] = useState("");
  const [obsFlag, setObsFlag] = useState(false);
  const [iepUploading, setIepUploading] = useState(false);

  // Extracts text from an uploaded IEP document (PDF or plain text) and
  // appends it to this student's existing IEP notes rather than replacing
  // them, so re-uploading an updated IEP each year keeps prior history.
  const handleIepFile = async (file) => {
    if (!file) return;
    const lowerName = file.name.toLowerCase();
    const isPdf = lowerName.endsWith(".pdf");
    if (!isPdf && !lowerName.endsWith(".txt")) {
      showToast("Please upload a .pdf or .txt IEP document.", "clay");
      return;
    }
    setIepUploading(true);
    try {
      const text = (isPdf ? await extractTextFromPdf(await file.arrayBuffer()) : await file.text()).trim();
      if (!text) {
        showToast("Couldn't find any text in that file — it may be a scanned image.", "clay");
        return;
      }
      const stamp = new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
      const uploadHtml = `<p><strong>Uploaded ${stamp} (${escapeHtml(file.name)}):</strong></p><p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
      const merged = student.iep ? `${student.iep}${uploadHtml}` : uploadHtml;
      updateStudent(student.id, { iep: merged, hasIep: true });
      showToast(`IEP document added for ${student.name || "this student"}.`);
    } catch {
      showToast("Couldn't read that IEP document — it may be a scanned image rather than real text.", "clay");
    } finally {
      setIepUploading(false);
    }
  };

  const flags = [];
  if (student.hasIep) flags.push({ icon: <FileText size={11} />, label: "IEP" });
  if (student.el) flags.push({ icon: <Languages size={11} />, label: student.elLevel ? `EL · ${student.elLevel}` : "EL" });
  if (hasTextContent(student.behaviorNotes)) flags.push({ icon: <AlertTriangle size={11} />, label: "Behavior" });
  if (student.vision) flags.push({ icon: <Eye size={11} />, label: "Vision" });
  if (student.hearing) flags.push({ icon: <Ear size={11} />, label: "Hearing" });

  const submitObservation = () => {
    if (!obsText.trim()) return;
    logObservation(student.id, obsText, obsFlag);
    setObsText("");
    setObsFlag(false);
  };

  return (
    <div style={{ border: `1px solid ${T.line}`, borderRadius: 10, background: T.paper, overflow: "hidden" }}>
      <div onClick={setExpanded} style={{ display: "flex", alignItems: "center", gap: 12, padding: "13px 16px", cursor: "pointer" }}>
        <input
          value={student.name}
          onChange={(e) => updateStudent(student.id, { name: e.target.value })}
          onClick={(e) => e.stopPropagation()}
          placeholder="Student name"
          className="sans"
          style={{ border: "none", outline: "none", background: "transparent", fontSize: 15, fontWeight: 600, color: T.ink, flex: "0 1 220px", minWidth: 140 }}
        />
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: 1 }}>
          {flags.map((f, i) => (
            <span
              key={i}
              className="sans chip"
              style={{ display: "flex", alignItems: "center", gap: 4, background: T.brassSoft, color: "#7A5A18", borderRadius: 12, padding: "3px 9px", fontSize: 11, fontWeight: 600 }}
            >
              {f.icon}
              {f.label}
            </span>
          ))}
          {student.academicLevel && (
            <span className="sans" style={{ background: T.paperDim, color: "#8A8272", borderRadius: 12, padding: "3px 9px", fontSize: 11, fontWeight: 600, textTransform: "capitalize" }}>
              {student.academicLevel} level
            </span>
          )}
          {student.observationLog.length > 0 && (
            <span className="sans" style={{ display: "flex", alignItems: "center", gap: 4, background: T.sageSoft, color: T.sage, borderRadius: 12, padding: "3px 9px", fontSize: 11, fontWeight: 600 }}>
              <StickyNote size={11} /> {student.observationLog.length}
            </span>
          )}
        </div>
        <button
          onClick={(e) => {
            e.stopPropagation();
            removeStudent(student.id);
          }}
          style={{ background: "none", border: "none", color: "#B0A890", padding: 4 }}
          aria-label="Remove student"
        >
          <Trash2 size={15} />
        </button>
        {expanded ? <ChevronUp size={16} color="#8A8272" /> : <ChevronDown size={16} color="#8A8272" />}
      </div>

      {expanded && (
        <div className="fade-in sans" style={{ padding: "4px 16px 20px", borderTop: `1px solid ${T.line}` }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginTop: 16 }}>
            <Field label="Academic level">
              <select value={student.academicLevel} onChange={(e) => updateStudent(student.id, { academicLevel: e.target.value })} style={inputStyle}>
                <option value="low">Needs support</option>
                <option value="medium">On level</option>
                <option value="high">Advanced</option>
              </select>
            </Field>

            <Field label="English Learner">
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                  <input type="checkbox" checked={student.el} onChange={(e) => updateStudent(student.id, { el: e.target.checked })} />
                  EL student
                </label>
                {student.el && (
                  <select value={student.elLevel} onChange={(e) => updateStudent(student.id, { elLevel: e.target.value })} style={{ ...inputStyle, flex: 1 }}>
                    <option value="">Proficiency level</option>
                    <option value="beginning">Beginning</option>
                    <option value="intermediate">Intermediate</option>
                    <option value="advanced">Advanced</option>
                  </select>
                )}
              </div>
            </Field>

            {otherPeriods.length > 0 && (
              <Field label="Move to another period" full hint="notes, IEP status, and observation log move with the student; seat assignment and friend/avoid pairings reset">
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <select value={movePeriod} onChange={(e) => setMovePeriod(e.target.value)} style={{ ...inputStyle, flex: 1 }}>
                    {otherPeriods.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => moveStudentToPeriod(student.id, movePeriod)}
                    className="sans"
                    style={btnGhost}
                  >
                    Move
                  </button>
                </div>
              </Field>
            )}

            <Field label="IEP / 504 accommodations" full hint="upload a document to append its text below">
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={student.hasIep}
                  onChange={(e) => updateStudent(student.id, { hasIep: e.target.checked })}
                />
                Has IEP / 504 plan
              </label>
              <Suspense fallback={<div style={{ ...inputStyle, minHeight: 60, color: "#A89F8C" }}>Loading editor…</div>}>
                <RichTextEditor
                  value={student.iep}
                  onChange={(html) => updateStudent(student.id, { iep: html })}
                  placeholder="e.g., preferential seating near instruction, extended time, reduced distractions..."
                />
              </Suspense>
              <div style={{ marginTop: 6, position: "relative" }}>
                <label
                  htmlFor={`iep-file-${student.id}`}
                  className="sans"
                  style={{ ...btnGhost, display: "inline-flex", padding: "5px 10px", fontSize: 11.5, opacity: iepUploading ? 0.6 : 1 }}
                >
                  {iepUploading ? <Loader2 size={12} className="spin" /> : <Upload size={12} />}
                  {iepUploading ? "Reading document…" : "Upload IEP document"}
                </label>
                <input
                  id={`iep-file-${student.id}`}
                  type="file"
                  accept=".pdf,.txt,application/pdf,text/plain"
                  onChange={(e) => {
                    handleIepFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                  style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
                />
              </div>
            </Field>

            <Field label="Behavior notes" full hint="also updated automatically by flagged observations below">
              <Suspense fallback={<div style={{ ...inputStyle, minHeight: 60, color: "#A89F8C" }}>Loading editor…</div>}>
                <RichTextEditor
                  value={student.behaviorNotes}
                  onChange={(html) => updateStudent(student.id, { behaviorNotes: html })}
                  placeholder="e.g., off-task when seated near peers, escalates with talkative neighbors..."
                />
              </Suspense>
            </Field>

            <Field label="Sensory">
              <div style={{ display: "flex", gap: 14 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                  <input type="checkbox" checked={student.vision} onChange={(e) => updateStudent(student.id, { vision: e.target.checked })} />
                  Vision — needs front
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                  <input type="checkbox" checked={student.hearing} onChange={(e) => updateStudent(student.id, { hearing: e.target.checked })} />
                  Hearing — needs front
                </label>
              </div>
            </Field>
          </div>

          {others.length > 0 && (
            <div style={{ marginTop: 18, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
              <Field label="Pairs well with" hint="friend / positive-working pairing">
                <RelationPicker student={student} others={others} field="friends" toggleRelation={toggleRelation} tone="sage" />
              </Field>
              <Field label="Must not sit near" hint="known conflict — treated as a hard rule">
                <RelationPicker student={student} others={others} field="avoid" toggleRelation={toggleRelation} tone="clay" />
              </Field>
            </div>
          )}

          {/* Quick observations */}
          <div style={{ marginTop: 20 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: "#6B6455", marginBottom: 8, letterSpacing: "0.02em", display: "flex", alignItems: "center", gap: 5 }}>
              <StickyNote size={12} color={T.brass} /> QUICK OBSERVATIONS
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input
                value={obsText}
                onChange={(e) => setObsText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitObservation()}
                placeholder="e.g., distracted next to Ethan today — moved seats"
                style={{ ...inputStyle, flex: 1, minWidth: 180 }}
              />
              <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: T.clay, whiteSpace: "nowrap" }}>
                <input type="checkbox" checked={obsFlag} onChange={(e) => setObsFlag(e.target.checked)} />
                <Flag size={11} /> Flag for seating
              </label>
              <button onClick={submitObservation} className="sans" style={{ ...btnGhost, padding: "7px 12px" }}>
                Log
              </button>
            </div>

            {student.observationLog.length > 0 && (
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6, maxHeight: 140, overflowY: "auto" }}>
                {student.observationLog.map((o) => (
                  <div
                    key={o.id}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      fontSize: 12.5,
                      color: T.graphite,
                      background: o.flagged ? T.claySoft : T.paperDim,
                      borderRadius: 7,
                      padding: "6px 10px",
                    }}
                  >
                    <span style={{ fontWeight: 700, color: "#8A8272", flexShrink: 0 }}>{o.date}</span>
                    <span style={{ flex: 1 }}>{o.text}</span>
                    {o.flagged && <Flag size={11} color={T.clay} style={{ flexShrink: 0, marginTop: 2 }} />}
                    <button onClick={() => removeObservation(student.id, o.id)} style={{ background: "none", border: "none", color: "#B0A890", padding: 0, flexShrink: 0 }}>
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function RelationPicker({ student, others, field, toggleRelation, tone }) {
  const activeColor = tone === "sage" ? T.sage : T.clay;
  const activeBg = tone === "sage" ? T.sageSoft : T.claySoft;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, maxHeight: 110, overflowY: "auto", padding: 2 }}>
      {others
        .filter((o) => o.name.trim())
        .map((o) => {
          const active = student[field].includes(o.id);
          return (
            <button
              key={o.id}
              onClick={() => toggleRelation(student.id, o.id, field)}
              className="chip"
              style={{
                border: `1px solid ${active ? activeColor : T.line}`,
                background: active ? activeBg : "transparent",
                color: active ? activeColor : "#8A8272",
                borderRadius: 14,
                padding: "4px 10px",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {active && <Check size={10} style={{ marginRight: 3, marginBottom: -1 }} />}
              {o.name}
            </button>
          );
        })}
    </div>
  );
}

function Field({ label, hint, full, children }) {
  return (
    <div style={{ gridColumn: full ? "1 / -1" : "auto" }}>
      <div style={{ fontSize: 11.5, fontWeight: 700, color: "#6B6455", marginBottom: 6, letterSpacing: "0.02em" }}>
        {label}
        {hint && <span style={{ fontWeight: 400, color: "#A89F8C" }}> — {hint}</span>}
      </div>
      {children}
    </div>
  );
}

const inputStyle = {
  width: "100%",
  border: `1px solid ${T.line}`,
  borderRadius: 7,
  padding: "8px 10px",
  fontSize: 13,
  background: T.paper,
  color: T.ink,
  outline: "none",
};

// ================= Chart View =================
function ChartView({
  students,
  layoutType,
  setLayoutType,
  rows,
  setRows,
  cols,
  setCols,
  numPods,
  setNumPods,
  perPod,
  setPerPod,
  numPairs,
  setNumPairs,
  pairCols,
  setPairCols,
  options,
  setOptions,
  seats,
  assignment,
  violations,
  hasGenerated,
  handleGenerate,
  studentById,
  unseated,
  draggedStudent,
  setDraggedStudent,
  handleDrop,
}) {
  const seatCount = seats.length;

  return (
    <div className="fade-in">
      {/* Controls */}
      <div style={{ display: "grid", gridTemplateColumns: "1.3fr 1fr", gap: 20, marginBottom: 24, alignItems: "start" }}>
        <div style={{ border: `1px solid ${T.line}`, borderRadius: 10, padding: 18, background: T.paperDim }}>
          <div className="sans" style={{ fontSize: 12, fontWeight: 700, color: "#6B6455", marginBottom: 12, letterSpacing: "0.03em" }}>
            ROOM LAYOUT
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            {[
              { id: "grid", label: "Rows & columns" },
              { id: "pods", label: "Pods / tables" },
              { id: "pairs", label: "Pairs" },
            ].map((opt) => (
              <button
                key={opt.id}
                onClick={() => setLayoutType(opt.id)}
                className="sans"
                style={{
                  padding: "7px 13px",
                  borderRadius: 7,
                  fontSize: 12.5,
                  fontWeight: 600,
                  border: `1px solid ${layoutType === opt.id ? T.ink : T.line}`,
                  background: layoutType === opt.id ? T.ink : "transparent",
                  color: layoutType === opt.id ? T.paper : T.graphite,
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {layoutType === "grid" && (
            <div style={{ display: "flex", gap: 20 }}>
              <NumberField label="Rows" value={rows} setValue={setRows} min={1} max={10} />
              <NumberField label="Columns" value={cols} setValue={setCols} min={1} max={10} />
            </div>
          )}
          {layoutType === "pods" && (
            <div style={{ display: "flex", gap: 20 }}>
              <NumberField label="Number of pods" value={numPods} setValue={setNumPods} min={1} max={12} />
              <NumberField label="Seats per pod" value={perPod} setValue={setPerPod} min={2} max={6} />
            </div>
          )}
          {layoutType === "pairs" && (
            <div style={{ display: "flex", gap: 20 }}>
              <NumberField label="Number of pairs" value={numPairs} setValue={setNumPairs} min={1} max={20} />
              <NumberField label="Columns of pairs" value={pairCols} setValue={setPairCols} min={1} max={8} />
            </div>
          )}

          <div className="sans" style={{ fontSize: 12, color: seatCount < students.length ? T.clay : "#8A8272", marginTop: 12, fontWeight: 600 }}>
            {seatCount} seats for {students.length} students
            {seatCount < students.length && " — add more seats"}
          </div>
        </div>

        <div style={{ border: `1px solid ${T.line}`, borderRadius: 10, padding: 18, background: T.paperDim }}>
          <div className="sans" style={{ fontSize: 12, fontWeight: 700, color: "#6B6455", marginBottom: 12, letterSpacing: "0.03em" }}>
            PRIORITIES
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
            <ToggleRow label="Balance academic levels within groups" checked={options.balanceAcademic} onChange={(v) => setOptions((o) => ({ ...o, balanceAcademic: v }))} />
            <ToggleRow label="Separate students with behavior notes" checked={options.separateBehavior} onChange={(v) => setOptions((o) => ({ ...o, separateBehavior: v }))} />
            <ToggleRow label="Honor positive pairings when possible" checked={options.honorFriends} onChange={(v) => setOptions((o) => ({ ...o, honorFriends: v }))} />
          </div>
          <button onClick={handleGenerate} className="sans" style={{ ...btnPrimary, marginTop: 16, width: "100%", justifyContent: "center", background: T.brass }}>
            <Wand2 size={16} /> {hasGenerated ? "Regenerate chart" : "Generate seating chart"}
          </button>
        </div>
      </div>

      {violations.length > 0 && (
        <div
          className="sans fade-in"
          style={{ display: "flex", gap: 10, alignItems: "flex-start", background: T.claySoft, border: `1px solid ${T.clay}55`, borderRadius: 9, padding: "12px 16px", marginBottom: 18, fontSize: 13, color: "#7A3323" }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>{violations.length} pairing{violations.length > 1 ? "s" : ""} couldn't be fully separated</strong> given the room size —{" "}
            {violations.map((v, i) => (
              <span key={v.key}>
                {v.a} &amp; {v.b}
                {i < violations.length - 1 ? ", " : ""}
              </span>
            ))}
            . Try a larger layout or drag students manually below.
          </div>
        </div>
      )}

      {hasGenerated ? (
        <SeatGrid layoutType={layoutType} seats={seats} assignment={assignment} studentById={studentById} draggedStudent={draggedStudent} setDraggedStudent={setDraggedStudent} handleDrop={handleDrop} />
      ) : (
        <div style={{ border: `1.5px dashed ${T.line}`, borderRadius: 12, padding: "56px 24px", textAlign: "center", background: T.paperDim }}>
          <Wand2 size={26} color={T.brass} style={{ marginBottom: 10 }} />
          <div className="serif" style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
            Set your room, then generate
          </div>
          <div className="sans" style={{ fontSize: 13.5, color: "#8A8272" }}>
            The chart will honor avoid-pairs, IEP front-row needs, EL support, and behavior separation automatically.
          </div>
        </div>
      )}

      {hasGenerated && unseated.length > 0 && (
        <div className="sans" style={{ marginTop: 20, fontSize: 12.5, color: T.clay, fontWeight: 600 }}>
          Unseated (not enough seats): {unseated.map((s) => s.name).join(", ")}
        </div>
      )}

      {hasGenerated && (
        <div className="sans" style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#A89F8C" }}>
          <Info size={12} /> Drag any student onto another seat to swap manually.
        </div>
      )}
    </div>
  );
}

function NumberField({ label, value, setValue, min, max }) {
  return (
    <div>
      <div className="sans" style={{ fontSize: 11.5, fontWeight: 600, color: "#8A8272", marginBottom: 4 }}>
        {label}
      </div>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => setValue(Math.max(min, Math.min(max, Number(e.target.value) || min)))}
        className="sans"
        style={{ ...inputStyle, width: 64 }}
      />
    </div>
  );
}

function ToggleRow({ label, checked, onChange }) {
  return (
    <label className="sans" style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 13, color: T.graphite, cursor: "pointer" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function SeatGrid({ layoutType, seats, assignment, studentById, draggedStudent, setDraggedStudent, handleDrop }) {
  if (layoutType === "pods") {
    const groups = {};
    seats.forEach((s) => {
      if (!groups[s.groupId]) groups[s.groupId] = [];
      groups[s.groupId].push(s);
    });
    return (
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 18 }}>
        {Object.entries(groups).map(([groupId, groupSeats]) => (
          <div key={groupId} style={{ border: `1px solid ${T.line}`, borderRadius: 10, padding: 12, background: T.paperDim }}>
            <div className="sans" style={{ fontSize: 10.5, fontWeight: 700, color: "#A89F8C", marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em" }}>
              Table {parseInt(groupId.replace("pod", "")) + 1}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {groupSeats.map((seat) => (
                <SeatCell key={seat.id} seat={seat} student={assignment[seat.id] ? studentById[assignment[seat.id]] : null} draggedStudent={draggedStudent} setDraggedStudent={setDraggedStudent} handleDrop={handleDrop} />
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (layoutType === "pairs") {
    const groups = {};
    seats.forEach((s) => {
      if (!groups[s.groupId]) groups[s.groupId] = [];
      groups[s.groupId].push(s);
    });
    return (
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14 }}>
        {Object.entries(groups).map(([groupId, groupSeats]) => (
          <div key={groupId} style={{ border: `1px solid ${T.line}`, borderRadius: 10, padding: 10, background: T.paperDim, display: "flex", gap: 8 }}>
            {groupSeats.map((seat) => (
              <SeatCell key={seat.id} seat={seat} student={assignment[seat.id] ? studentById[assignment[seat.id]] : null} draggedStudent={draggedStudent} setDraggedStudent={setDraggedStudent} handleDrop={handleDrop} wide />
            ))}
          </div>
        ))}
      </div>
    );
  }

  const maxRow = Math.max(...seats.map((s) => s.row), 0);
  const maxCol = Math.max(...seats.map((s) => s.col), 0);
  return (
    <div>
      <div className="sans" style={{ textAlign: "center", fontSize: 11, fontWeight: 700, letterSpacing: "0.12em", color: "#A89F8C", marginBottom: 14, textTransform: "uppercase" }}>
        Front of room
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, alignItems: "center" }}>
        {Array.from({ length: maxRow + 1 }).map((_, r) => (
          <div key={r} style={{ display: "flex", gap: 10 }}>
            {Array.from({ length: maxCol + 1 }).map((_, c) => {
              const seat = seats.find((s) => s.row === r && s.col === c);
              if (!seat) return <div key={c} style={{ width: 108 }} />;
              return (
                <SeatCell key={seat.id} seat={seat} student={assignment[seat.id] ? studentById[assignment[seat.id]] : null} draggedStudent={draggedStudent} setDraggedStudent={setDraggedStudent} handleDrop={handleDrop} />
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function SeatCell({ seat, student, draggedStudent, setDraggedStudent, handleDrop, wide }) {
  const flagIcons = [];
  if (student?.hasIep) flagIcons.push(<FileText key="iep" size={10} />);
  if (student?.el) flagIcons.push(<Languages key="el" size={10} />);
  if (hasTextContent(student?.behaviorNotes)) flagIcons.push(<AlertTriangle key="beh" size={10} />);
  if (student?.vision) flagIcons.push(<Eye key="vis" size={10} />);
  if (student?.hearing) flagIcons.push(<Ear key="hear" size={10} />);

  return (
    <div
      draggable={!!student}
      onDragStart={() => student && setDraggedStudent(student.id)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={() => handleDrop(seat.id)}
      className="seat sans"
      style={{
        width: wide ? 108 : 100,
        minHeight: 64,
        border: `1.5px solid ${student ? T.ink : T.line}`,
        borderRadius: 8,
        background: student ? T.paper : "transparent",
        padding: "8px 9px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        boxShadow: student ? "0 1px 3px rgba(0,0,0,0.06)" : "none",
        cursor: student ? "grab" : "default",
      }}
    >
      {student ? (
        <>
          <div style={{ fontSize: 12.5, fontWeight: 700, color: T.ink, lineHeight: 1.2, marginBottom: flagIcons.length ? 4 : 0 }}>
            {student.name || "—"}
          </div>
          {flagIcons.length > 0 && <div style={{ display: "flex", gap: 4, color: T.brass }}>{flagIcons}</div>}
        </>
      ) : (
        <div style={{ fontSize: 11, color: "#C7BFAB", textAlign: "center" }}>empty</div>
      )}
    </div>
  );
}
