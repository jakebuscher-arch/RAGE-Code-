import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { OfficeManager } from "../office/officeManager.js";

export class RageMCPServer {
  private server: Server;
  private officeManager: OfficeManager;

  constructor() {
    this.officeManager = new OfficeManager();
    this.server = new Server(
      {
        name: "rage-code-v8",
        version: "8.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "ask_office_manager",
            description: "Talk to the RAGE Code Office Manager to coordinate engineering tasks, read files, or run commands.",
            inputSchema: {
              type: "object",
              properties: {
                message: {
                  type: "string",
                  description: "The message or task for the Office Manager",
                },
              },
              required: ["message"],
            },
          },
          // Add other tools directly if needed
        ],
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "ask_office_manager") {
         const message = request.params.arguments?.message as string;
         const response = await this.officeManager.handleUserMessage(message);
         return {
           content: [{ type: "text", text: response }],
         };
      }
      
      throw new Error(`Tool not found: ${request.params.name}`);
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("RAGE Code V8 MCP Server running on stdio");
  }
}
