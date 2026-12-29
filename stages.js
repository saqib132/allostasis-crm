// The one list of stages, loaded from the database table public.stages.
// Add, rename or reorder stages on the Settings page (or see DATABASE.md). Nothing in the code needs editing:
// filters, dropdowns, pipeline columns and labels all read from here.
// The values below are only a fallback for the first paint before the database answers.
import { db } from './api.js';

// key -> { label, tone, position, allowsSequences, pipelineSort, pipelineAsc, description }
export const STATUS = {};
// Every stage, in order.
export const LEAD_STAGES = [];
// Stages that can have email sequences (New cannot).
export const STAGE_ORDER = [];

const FALLBACK = [
  { key: 'new', label: 'New', tone: 'soft', position: 10, allows_sequences: false, pipeline_sort: 'created_at', pipeline_sort_asc: false, description: 'Imported or not sorted yet. Nothing automatic happens here.' },
  { key: 'booked', label: 'Upcoming', tone: 'white', position: 20, allows_sequences: true, pipeline_sort: 'meeting_start_time', pipeline_sort_asc: true, description: 'Booked a call. Slack asks if they showed up, 30 minutes after.' },
  { key: 'no_show', label: 'No-show', tone: 'white', position: 30, allows_sequences: true, pipeline_sort: 'updated_at', pipeline_sort_asc: false, description: 'Missed their call.' },
  { key: 'attended', label: 'Session done', tone: 'soft', position: 40, allows_sequences: true, pipeline_sort: 'updated_at', pipeline_sort_asc: false, description: 'Made the call.' },
  { key: 'client', label: 'Client', tone: 'accent', position: 50, allows_sequences: true, pipeline_sort: 'updated_at', pipeline_sort_asc: false, description: null },
  { key: 'not_interested', label: 'Not interested', tone: 'muted', position: 60, allows_sequences: true, pipeline_sort: 'updated_at', pipeline_sort_asc: false, description: null }
];

// Arrays and the map are changed in place, so every file that imported them sees the new list.
function apply(rows) {
  const sorted = [...rows].sort((a, b) => a.position - b.position);
  for (const k of Object.keys(STATUS)) delete STATUS[k];
  for (const s of sorted) {
    STATUS[s.key] = {
      label: s.label, tone: s.tone, position: s.position, allowsSequences: s.allows_sequences,
      pipelineSort: s.pipeline_sort, pipelineAsc: s.pipeline_sort_asc, description: s.description
    };
  }
  LEAD_STAGES.splice(0, LEAD_STAGES.length, ...sorted.map(s => s.key));
  STAGE_ORDER.splice(0, STAGE_ORDER.length, ...sorted.filter(s => s.allows_sequences).map(s => s.key));
}
apply(FALLBACK);

export async function loadStages() {
  const { data, error } = await db.from('stages').select('*').order('position');
  if (error) throw error;
  if (data?.length) apply(data);
}

// Readable name for a stage key, e.g. 'no_show' -> 'No-show'. Unknown keys come back as they are.
export function stageLabel(key) {
  return STATUS[key]?.label || key || '';
}
