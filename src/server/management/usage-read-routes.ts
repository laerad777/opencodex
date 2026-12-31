import type { ManagementContext } from "./context";
import { handleExternalUsageRoutes } from "./external-usage-routes";
import { handleUsageTimelineRoutes } from "./usage-timeline-routes";

/** Usage reads beside the ledger report. */
export async function handleUsageReadRoutes(ctx: ManagementContext): Promise<Response | null> {
  return (await handleUsageTimelineRoutes(ctx)) ?? handleExternalUsageRoutes(ctx);
}
