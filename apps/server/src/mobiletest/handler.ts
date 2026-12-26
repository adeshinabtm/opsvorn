import type { TaskHandler } from '../runner/tasks';
import { handleTask as handleSynthetic } from '../telemetry/synthetics/handler';

/** Runs one mobile app test on the server or a private location's runner (see runner/tasks.ts). */
export const handleTask: TaskHandler = (task, io) => {
  if (task.payload.type && task.payload.type !== 'mobile') throw new Error('A mobile task must run a mobile app test');
  return handleSynthetic({ ...task, payload: { ...task.payload, type: 'mobile' } }, io);
};
