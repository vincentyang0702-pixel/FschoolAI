/**
 * Chrome Extension API Routes
 *
 * The secure bridge between Aryan's Chrome extension and both databases.
 * Extension NEVER writes to Supabase directly — all data flows through here.
 *
 * The backend decides where each piece of data goes:
 *   - Structured academic data (grades, assignments, courses) → FschoolAI Supabase
 *   - Course content (syllabus, notes, lecture pages) → FschoolAI Supabase (shared courses table)
 *   - Behavioral signals (page time, scroll, stress) → NeuroAGI Brain Supabase
 *
 * Endpoints:
 *   POST /api/extension/sync      — Canvas data, grades, assignments
 *   POST /api/extension/content   — Syllabus, lecture notes, course pages
 *   POST /api/extension/signal    — Behavioral signals → NeuroAGI brain
 *   GET  /api/extension/status    — Health check + user sync status
 */

import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/error-handler';
import { createClient } from '@supabase/supabase-js';
import { signalIngestion } from '../services/signal-ingestion';

const router = Router();

// FschoolAI Production DB (structured academic data)
const fschoolDb = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY!
);

// NeuroAGI Brain DB (behavioral signals)
const brainDb = createClient(
  process.env.BRAIN_SUPABASE_URL!,
  process.env.BRAIN_SUPABASE_SERVICE_ROLE_KEY || process.env.BRAIN_SUPABASE_ANON_KEY!
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/extension/sync
// Receives structured Canvas data from the extension: courses, assignments, grades
// Writes to FschoolAI Supabase
// ─────────────────────────────────────────────────────────────────────────────
router.post('/sync', asyncHandler(async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user?.userId) return res.status(401).json({ error: 'Unauthorized' });

  const { courses, assignments, grades, modules, portal_url } = req.body;

  const results: Record<string, any> = {};

  // Upsert courses
  if (courses && courses.length > 0) {
    const courseRows = courses.map((c: any) => ({
      user_id: user.userId,
      canvas_course_id: c.canvas_course_id || c.id?.toString(),
      name: c.name,
      code: c.code || c.course_code,
      semester: c.semester || c.term,
      professor: c.professor || c.instructor,
      current_score: c.current_score ?? null,
      final_score: c.final_score ?? null,
      color: c.color ?? null,
      updated_at: new Date().toISOString(),
    }));

    const { data, error } = await fschoolDb
      .from('courses')
      .upsert(courseRows, { onConflict: 'user_id,canvas_course_id', ignoreDuplicates: false });

    results.courses = error ? { error: error.message } : { synced: courseRows.length };
  }

  // Upsert assignments
  if (assignments && assignments.length > 0) {
    // Get course id mapping (canvas_course_id → db id)
    const { data: courseMap } = await fschoolDb
      .from('courses')
      .select('id, canvas_course_id')
      .eq('user_id', user.userId);

    const idMap: Record<string, number> = {};
    (courseMap || []).forEach((c: any) => { idMap[c.canvas_course_id] = c.id; });

    const assignmentRows = assignments.map((a: any) => ({
      user_id: user.userId,
      course_id: idMap[a.canvas_course_id?.toString()] ?? null,
      canvas_assignment_id: a.canvas_assignment_id || a.id?.toString(),
      title: a.title || a.name,
      due_at: a.due_at ?? null,
      points_possible: a.points_possible ?? null,
      grade: a.grade ?? null,
      submitted: a.submitted ?? false,
      graded: a.graded ?? false,
      html_url: a.html_url ?? null,
      updated_at: new Date().toISOString(),
    }));

    const { error } = await fschoolDb
      .from('assignments')
      .upsert(assignmentRows, { onConflict: 'user_id,canvas_assignment_id', ignoreDuplicates: false });

    results.assignments = error ? { error: error.message } : { synced: assignmentRows.length };
  }

  // Upsert modules
  if (modules && modules.length > 0) {
    const moduleRows = modules.map((m: any) => ({
      user_id: user.userId,
      canvas_module_id: m.canvas_module_id || m.id?.toString(),
      name: m.name,
      position: m.position ?? null,
      items: m.items ?? null,
      created_at: new Date().toISOString(),
    }));

    const { error } = await fschoolDb
      .from('modules')
      .upsert(moduleRows, { onConflict: 'user_id,canvas_module_id', ignoreDuplicates: false });

    results.modules = error ? { error: error.message } : { synced: moduleRows.length };
  }

  // Update user last_active_date
  await fschoolDb
    .from('users')
    .update({ last_active_date: new Date().toISOString().split('T')[0] })
    .eq('id', user.userId);

  return res.json({ success: true, results });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/extension/content
// Receives course content captured from university portals: syllabus, lecture notes, pages
// Writes to FschoolAI Supabase (shared courses table — same content for all students in a course)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/content', asyncHandler(async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user?.userId) return res.status(401).json({ error: 'Unauthorized' });

  const { canvas_course_id, content_type, title, body, url, captured_at } = req.body;

  if (!canvas_course_id || !content_type || !body) {
    return res.status(400).json({ error: 'canvas_course_id, content_type, and body are required' });
  }

  // Look up the course in DB
  const { data: course } = await fschoolDb
    .from('courses')
    .select('id')
    .eq('user_id', user.userId)
    .eq('canvas_course_id', canvas_course_id.toString())
    .single();

  if (!course) {
    return res.status(404).json({ error: 'Course not found — sync courses first via /api/extension/sync' });
  }

  // Store content in canvas_data (shared content table)
  const { error } = await fschoolDb
    .from('canvas_data')
    .upsert({
      user_id: user.userId,
      course_id: course.id,
      data_type: content_type, // 'syllabus' | 'lecture_notes' | 'page' | 'announcement'
      title: title ?? url ?? 'Untitled',
      content: body,
      source_url: url ?? null,
      captured_at: captured_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,course_id,data_type,title', ignoreDuplicates: false });

  if (error) return res.status(500).json({ error: error.message });

  return res.json({ success: true, course_id: course.id, content_type });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/extension/signal
// Receives behavioral signals from the extension: page time, scroll depth, stress indicators
// Routes to NeuroAGI Brain Supabase — NOT FschoolAI
// ─────────────────────────────────────────────────────────────────────────────
router.post('/signal', asyncHandler(async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user?.userId) return res.status(401).json({ error: 'Unauthorized' });

  const { signal_type, subtype, value, value_text, value_json, source, metadata, occurred_at } = req.body;

  if (!signal_type) {
    return res.status(400).json({ error: 'signal_type is required' });
  }

  // Get brain person_id from users table
  const { data: userData } = await fschoolDb
    .from('users')
    .select('brain_person_id')
    .eq('id', user.userId)
    .single();

  if (!userData?.brain_person_id) {
    return res.status(400).json({
      error: 'No brain_person_id found for this user. User must be registered in NeuroAGI first.'
    });
  }

  // Route signal to NeuroAGI brain via signal ingestion service
  const result = await signalIngestion.ingest({
    person_id: userData.brain_person_id,
    signal_type,
    subtype: subtype ?? 'extension',
    value: value ?? null,
    value_text: value_text ?? null,
    value_json: value_json ?? null,
    source: source ?? 'chrome_extension',
    confidence: metadata?.confidence ?? 0.8,
    metadata: {
      ...metadata,
      fschool_user_id: user.userId,
      captured_via: 'chrome_extension',
    },
    occurred_at: occurred_at ?? new Date().toISOString(),
  });

  return res.json({ success: true, signal_id: result?.id ?? null });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/extension/status
// Returns sync status for the current user — useful for the extension popup
// ─────────────────────────────────────────────────────────────────────────────
router.get('/status', asyncHandler(async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user?.userId) return res.status(401).json({ error: 'Unauthorized' });

  const [{ data: userData }, { count: courseCount }, { count: assignmentCount }] = await Promise.all([
    fschoolDb.from('users').select('last_active_date, canvas_synced_at, brain_person_id').eq('id', user.userId).single(),
    fschoolDb.from('courses').select('*', { count: 'exact', head: true }).eq('user_id', user.userId),
    fschoolDb.from('assignments').select('*', { count: 'exact', head: true }).eq('user_id', user.userId),
  ]);

  return res.json({
    user_id: user.userId,
    brain_connected: !!userData?.brain_person_id,
    last_active: userData?.last_active_date,
    canvas_synced_at: userData?.canvas_synced_at,
    courses_synced: courseCount ?? 0,
    assignments_synced: assignmentCount ?? 0,
  });
}));

export default router;
