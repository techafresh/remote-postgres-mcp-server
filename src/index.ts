import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { Octokit } from "octokit";
import { z } from "zod";
import { GitHubHandler } from "./github-handler";
import { withDatabase } from "../database/utils"
import { createErrorResponse, } from "./tools";
import { formatDatabaseError } from "../database/security";

// Context from the auth process, encrypted & stored in the auth token
// and provided to the DurableMCP as this.props
type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
};

const ALLOWED_USERNAMES = new Set<string>([
	// Add GitHub usernames of users who should have access to the image generation tool
	// For example: 'yourusername', 'coworkerusername'
]);

export class MyMCP extends McpAgent<Env, Record<string, never>, Props> {
	server = new McpServer({
		name: "Github OAuth Proxy Demo",
		version: "1.0.0",
	});

	async init() {
		// Hello, world!
		this.server.tool(
			"add",
			"Add two numbers the way only MCP can",
			{ a: z.number(), b: z.number() },
			async ({ a, b }) => ({
				content: [{ text: String(a + b), type: "text" }],
			}),
		);

		// Use the upstream access token to facilitate tools
		this.server.tool(
			"userInfoOctokit",
			"Get user info from GitHub, via Octokit",
			{},
			async () => {
				const octokit = new Octokit({ auth: this.props!.accessToken });
				return {
					content: [
						{
							text: JSON.stringify(await octokit.rest.users.getAuthenticated()),
							type: "text",
						},
					],
				};
			},
		);

		// Tool 1: List Tables - Available to all authenticated users
		this.server.tool(
			"listTables",
			"Get a list of all tables in the database along with their column information. Use this first to understand the database structure before querying.",
			{},
			async () => {
				try {
					return await withDatabase((this.env as any).DATABASE_URL, async (db) => {
						// Single query to get all table and column information (using your working query)
						const columns = await db.unsafe(`
							SELECT 
								table_name, 
								column_name, 
								data_type, 
								is_nullable,
								column_default
							FROM information_schema.columns 
							WHERE table_schema = 'public' 
							ORDER BY table_name, ordinal_position
						`);
						
						// Group columns by table
						const tableMap = new Map();
						for (const col of columns) {
							// Use snake_case property names as returned by the SQL query
							if (!tableMap.has(col.table_name)) {
								tableMap.set(col.table_name, {
									name: col.table_name,
									schema: 'public',
									columns: []
								});
							}
							tableMap.get(col.table_name).columns.push({
								name: col.column_name,
								type: col.data_type,
								nullable: col.is_nullable === 'YES',
								default: col.column_default
							});
						}
						
						const tableInfo = Array.from(tableMap.values());
						
						return {
							content: [
								{
									type: "text",
									text: `**Database Tables and Schema**\n\n${JSON.stringify(tableInfo, null, 2)}\n\n**Total tables found:** ${tableInfo.length}\n\n**Note:** Use the \`queryDatabase\` tool to run SELECT queries, or \`executeDatabase\` tool for write operations (if you have write access).`
								}
							]
						};
					});
				} catch (error) {
					console.error('listTables error:', error);
					return createErrorResponse(
						`Error retrieving database schema: ${formatDatabaseError(error)}`
					);
				}
			}
		);


		// Dynamically add tools based on the user's login. In this case, I want to limit
		// access to my Image Generation tool to just me
		if (ALLOWED_USERNAMES.has(this.props!.login)) {
			this.server.tool(
				"generateImage",
				"Generate an image using the `flux-1-schnell` model. Works best with 8 steps.",
				{
					prompt: z
						.string()
						.describe("A text description of the image you want to generate."),
					steps: z
						.number()
						.min(4)
						.max(8)
						.default(4)
						.describe(
							"The number of diffusion steps; higher values can improve quality but take longer. Must be between 4 and 8, inclusive.",
						),
				},
				async ({ prompt, steps }) => {
					const response = await this.env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
						prompt,
						steps,
					});

					return {
						content: [{ data: response.image!, mimeType: "image/jpeg", type: "image" }],
					};
				},
			);
		} 
	}
}

export default new OAuthProvider({
	// NOTE - during the summer 2025, the SSE protocol was deprecated and replaced by the Streamable-HTTP protocol
	// https://developers.cloudflare.com/agents/model-context-protocol/transport/#mcp-server-with-authentication
	apiHandlers: {
		"/sse": MyMCP.serveSSE("/sse"), // deprecated SSE protocol - use /mcp instead
		"/mcp": MyMCP.serve("/mcp"), // Streamable-HTTP protocol
	},
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
});
