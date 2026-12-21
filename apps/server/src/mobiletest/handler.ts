import type { TaskHandler } from '../runner/tasks';

/** Runs one mobile app test on the server or a private location's runner (see runner/tasks.ts). */
export const handleTask: TaskHandler = async () => {
  throw new Error('Mobile app tests are not implemented yet');
};
