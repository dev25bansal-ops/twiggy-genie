import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { getDb } from '../db/db.js';
import type { User } from './types.js';
import {
  TOOL_DESCRIPTIONS, addToCartInput, cancelOrderInput, createToolHandlers, getMenuInput, placeOrderInput,
  previewOrderInput, removeCartItemInput, searchDishesInput, searchRestaurantsInput, trackOrderInput, updateCartItemInput,
} from './tools.js';

type Db = ReturnType<typeof getDb>;

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(user: User, args: Record<string, unknown>): unknown;
}

const empty = z.object({});
const checkDishInput = z.object({ dish_id: z.string().min(1).describe('Dish id, e.g. "D0001".') });

function toJson(schema: z.ZodTypeAny): Record<string, unknown> {
  const s = zodToJsonSchema(schema, { $refStrategy: 'none' }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

/** JSON-schema tool definitions for the Genie LLM agent, backed by the same handlers as the MCP server. */
export function createAgentTools(db: Db): AgentTool[] {
  const t = createToolHandlers(db);
  const mk = (name: string, schema: z.ZodTypeAny, run: (user: User, args: never) => unknown): AgentTool => ({
    name, description: TOOL_DESCRIPTIONS[name] ?? name, parameters: toJson(schema), run: (user, args) => run(user, args as never),
  });
  return [
    mk('search_restaurants', searchRestaurantsInput, (u, a) => t.search_restaurants(u, a)),
    mk('get_menu', getMenuInput, (u, a) => t.get_menu(u, a)),
    mk('search_dishes', searchDishesInput, (u, a) => t.search_dishes(u, a)),
    mk('add_to_cart', addToCartInput, (u, a) => t.add_to_cart(u, a)),
    mk('view_cart', empty, (u) => t.view_cart(u)),
    mk('update_cart_item', updateCartItemInput, (u, a) => t.update_cart_item(u, a)),
    mk('remove_cart_item', removeCartItemInput, (u, a) => t.remove_cart_item(u, a)),
    mk('clear_cart', empty, (u) => t.clear_cart(u)),
    mk('preview_order', previewOrderInput, (u, a) => t.preview_order(u, a)),
    mk('place_order', placeOrderInput, (u, a) => t.place_order(u, a)),
    mk('track_order', trackOrderInput, (u, a) => t.track_order(u, a)),
    mk('cancel_order', cancelOrderInput, (u, a) => t.cancel_order(u, a)),
    mk('list_orders', empty, (u) => t.list_orders(u)),
    mk('get_profile', empty, (u) => t.get_profile(u)),
    mk('check_dish', checkDishInput, (u, a) => t.check_dish(u, a)),
  ];
}
