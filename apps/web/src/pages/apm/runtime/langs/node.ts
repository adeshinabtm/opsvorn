// Runtime charts for services instrumented with the Opsvorn SDK for Node.js (@opsvorn/sdk-node), which
// reports these every 10 seconds. A plain object with no imports; ../index.tsx documents the shape.
export default {
  language: 'nodejs',
  // dd-trace reports "javascript" and the same runtime.node.* metric names.
  aliases: ['javascript', 'node'],
  title: 'Node.js',
  guide: 'sdk-node',
  charts: [
    {
      id: 'cpu',
      title: 'CPU',
      description: 'Process CPU time as a percentage of one core (worker threads can take it above 100%).',
      unit: '%',
      type: 'area',
      stacked: true,
      series: [
        { metric: 'runtime.node.cpu.user', agg: 'avg', label: 'user' },
        { metric: 'runtime.node.cpu.system', agg: 'avg', label: 'system' },
      ],
    },
    {
      id: 'memory',
      title: 'Memory',
      description: 'Resident set size, the V8 heap, and memory held outside it by Buffers and native objects.',
      unit: 'By',
      series: [
        { metric: 'runtime.node.mem.rss', agg: 'avg', label: 'RSS' },
        { metric: 'runtime.node.mem.heap_total', agg: 'avg', label: 'heap total' },
        { metric: 'runtime.node.mem.heap_used', agg: 'avg', label: 'heap used' },
        { metric: 'runtime.node.mem.external', agg: 'avg', label: 'external' },
      ],
    },
    {
      id: 'heap-spaces',
      title: 'Heap used by space',
      description: 'V8 heap usage per space. An old_space that keeps growing after collections suggests a leak.',
      unit: 'By',
      type: 'area',
      stacked: true,
      series: [{ metric: 'runtime.node.heap.used_size.by.space', agg: 'avg', label: '', by: 'heap_space' }],
    },
    {
      id: 'event-loop-delay',
      title: 'Event loop delay',
      description: 'How late timers fire. Long synchronous work delays every request the process is handling.',
      unit: 'ns',
      series: [
        { metric: 'runtime.node.event_loop.delay', agg: 'p50', label: 'p50' },
        { metric: 'runtime.node.event_loop.delay', agg: 'p99', label: 'p99' },
        { metric: 'runtime.node.event_loop.delay', agg: 'max', label: 'max' },
      ],
    },
    {
      id: 'event-loop-utilization',
      title: 'Event loop utilization',
      description: 'Share of time the event loop spent running code rather than waiting for I/O.',
      unit: 'fraction',
      series: [{ metric: 'runtime.node.event_loop.utilization', agg: 'avg', label: 'utilization' }],
    },
    {
      id: 'gc-pause',
      title: 'GC pause',
      description: 'Garbage collection pauses, during which no JavaScript runs.',
      unit: 'ns',
      series: [
        { metric: 'runtime.node.gc.pause', agg: 'p50', label: 'p50' },
        { metric: 'runtime.node.gc.pause', agg: 'p99', label: 'p99' },
        { metric: 'runtime.node.gc.pause', agg: 'max', label: 'max' },
      ],
    },
    {
      id: 'gc-by-type',
      title: 'Garbage collections by type',
      description: 'Collections per interval. Scavenges are cheap young-generation collections; mark_sweep_compact is a full collection.',
      unit: '',
      type: 'bars',
      stacked: true,
      series: [{ metric: 'runtime.node.gc.pause.by.type', agg: 'count', label: '', by: 'gc_type' }],
    },
    {
      id: 'handles',
      title: 'Active handles and requests',
      description: 'Open sockets, servers and timers (handles), and in-flight libuv requests such as file system calls.',
      unit: '',
      series: [
        { metric: 'runtime.node.process.active_handles', agg: 'avg', label: 'handles' },
        { metric: 'runtime.node.process.active_requests', agg: 'avg', label: 'requests' },
      ],
    },
  ],
};
