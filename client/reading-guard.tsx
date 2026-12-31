import { useAgent, useAgents, useHosts, useWorkspaces } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef } from "react";
import type { Player, Reading } from "./player";

/**
 * Watches the host's live (non-archived) agent and workspace collections while a reply is loaded.
 * If the source agent or its workspace is archived, closed, or hard-deleted, immediately purges
 * the playback session from memory and all UI surfaces.
 */
export function ActiveReadingGuard({
  reading,
  hostId,
  player,
}: {
  reading: Reading;
  hostId: string;
  player: Player;
}) {
  const hostStatus = useHosts().find(item => item.serverId === hostId)?.status;
  const hostQuery = useMemo(() => ({ hosts: [hostId] as readonly string[] }), [hostId]);
  const activeAgents = useAgents(hostQuery);
  const activeWorkspaces = useWorkspaces(hostQuery);
  const agentWorkspaceId = useAgent(reading.agent, a => a.workspaceId);
  const seenLiveRef = useRef<string | null>(null);

  useEffect(() => {
    if (agentWorkspaceId) {
      player.setWorkspaceId(reading.agent, agentWorkspaceId);
    }
  }, [player, reading.agent, agentWorkspaceId]);

  useEffect(() => {
    if (hostStatus !== "online") return;
    const agentId = reading.agent;
    const isLiveAgent = activeAgents.some(ref => ref.id === agentId);
    if (isLiveAgent) {
      seenLiveRef.current = agentId;
      const wsId = reading.workspaceId || agentWorkspaceId;
      if (wsId && activeWorkspaces.length > 0 && !activeWorkspaces.some(ref => ref.id === wsId)) {
        player.discard(agentId);
      }
      return;
    }
    if (seenLiveRef.current === agentId || activeAgents.length > 0) {
      player.discard(agentId);
      return;
    }
    void player.verifyCurrentAlive();
  }, [
    player,
    reading.id,
    reading.agent,
    reading.workspaceId,
    agentWorkspaceId,
    hostStatus,
    activeAgents,
    activeWorkspaces,
  ]);

  return null;
}
