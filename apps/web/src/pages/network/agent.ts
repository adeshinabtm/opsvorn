import { linuxCommandWith } from '../agent/install';

/** Example address of the machine that runs the agent, as devices see it. */
export const AGENT_ADDRESS = '10.0.0.10';
/** One port takes every flow format, because each datagram is recognized by its content. */
export const AGENT_FLOW_PORT = 2055;
export const AGENT_TRAP_PORT = 162;

/** Installs the agent so that it receives flows and traps from devices and forwards them over HTTPS. */
export const agentCommand = (url: string, key: string) =>
  linuxCommandWith(url, key, [`OPSVORN_NETFLOW_PORT=${AGENT_FLOW_PORT}`, `OPSVORN_TRAPS_PORT=${AGENT_TRAP_PORT}`, 'OPSVORN_LISTEN_HOST=0.0.0.0']);
