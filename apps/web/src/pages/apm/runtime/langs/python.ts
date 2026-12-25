// Runtime tab charts for services instrumented with the Opsvorn Python SDK (`opsvorn_sdk/runtime.py`,
// documented in sdks/python/README.md). Loaded by the Runtime tab, which shows "<title> runtime" and,
// for a Python service without runtime metrics, a button to the `guide` Get started guide. Keep this
// a plain object literal without imports. Every point carries `process.pid`, so "Max" shows the
// busiest worker process.
export default {
  language: 'python',
  title: 'Python',
  guide: 'sdk-python',
  charts: [
    {
      id: 'cpu',
      title: 'CPU usage',
      description: 'CPU time as a percentage of one core. Max is the busiest worker process.',
      unit: 'percent',
      series: [
        { metric: 'runtime.python.cpu.percent', agg: 'avg', label: 'Average' },
        { metric: 'runtime.python.cpu.percent', agg: 'max', label: 'Max' },
      ],
    },
    {
      id: 'cpu-time',
      title: 'CPU time per interval',
      description: 'User and system CPU seconds each process used in every 10-second interval.',
      unit: 'second',
      series: [
        { metric: 'runtime.python.cpu.time.user', agg: 'avg', label: 'User' },
        { metric: 'runtime.python.cpu.time.sys', agg: 'avg', label: 'System' },
      ],
    },
    {
      id: 'memory',
      title: 'Memory (RSS)',
      description: 'Resident memory per process. Steady growth across requests suggests a leak.',
      unit: 'byte',
      series: [
        { metric: 'runtime.python.mem.rss', agg: 'avg', label: 'Average' },
        { metric: 'runtime.python.mem.rss', agg: 'max', label: 'Max' },
      ],
    },
    {
      id: 'threads',
      title: 'Threads',
      description: 'Live threads per process, including thread pool workers.',
      unit: 'thread',
      series: [
        { metric: 'runtime.python.thread_count', agg: 'avg', label: 'Average' },
        { metric: 'runtime.python.thread_count', agg: 'max', label: 'Max' },
      ],
    },
    {
      id: 'gc-collections',
      title: 'GC collections',
      description: 'Garbage collections per generation. Generation 2 collections are the slowest.',
      unit: 'collection',
      series: [
        { metric: 'runtime.python.gc.collections.gen0', agg: 'sum', label: 'Gen 0' },
        { metric: 'runtime.python.gc.collections.gen1', agg: 'sum', label: 'Gen 1' },
        { metric: 'runtime.python.gc.collections.gen2', agg: 'sum', label: 'Gen 2' },
      ],
    },
    {
      id: 'gc-pause',
      title: 'GC pauses',
      description: 'Time the garbage collector stopped the process, which delays every request it runs.',
      unit: 'millisecond',
      series: [
        { metric: 'runtime.python.gc.pause.time', agg: 'sum', label: 'Total paused' },
        { metric: 'runtime.python.gc.pause.duration', agg: 'p95', label: 'p95 pause' },
        { metric: 'runtime.python.gc.pause.max', agg: 'max', label: 'Longest pause' },
      ],
    },
    {
      id: 'gc-counts',
      title: 'GC generation counts',
      description: 'gc.get_count(): the counters that trigger the next collection of each generation.',
      unit: 'object',
      series: [
        { metric: 'runtime.python.gc.count.gen0', agg: 'avg', label: 'Gen 0' },
        { metric: 'runtime.python.gc.count.gen1', agg: 'avg', label: 'Gen 1' },
        { metric: 'runtime.python.gc.count.gen2', agg: 'avg', label: 'Gen 2' },
      ],
    },
    {
      id: 'file-descriptors',
      title: 'Open file descriptors',
      description: 'Open files and sockets per process (Linux and macOS).',
      unit: 'descriptor',
      series: [
        { metric: 'runtime.python.open_file_descriptors', agg: 'avg', label: 'Average' },
        { metric: 'runtime.python.open_file_descriptors', agg: 'max', label: 'Max' },
      ],
    },
    {
      id: 'context-switches',
      title: 'Context switches',
      description: 'Voluntary switches wait on I/O or locks; involuntary ones point to CPU contention.',
      unit: 'switch',
      series: [
        { metric: 'runtime.python.cpu.ctx_switch.voluntary', agg: 'sum', label: 'Voluntary' },
        { metric: 'runtime.python.cpu.ctx_switch.involuntary', agg: 'sum', label: 'Involuntary' },
      ],
    },
  ],
};
