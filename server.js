#!/usr/bin/env node
// tourmis-mcp-server: Model Context Protocol (MCP) adapter for the TourMIS API
// This server exposes a small set of "tools" over the MCP server transport
// allowing clients to set credentials and query the TourMIS data API.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { 
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';

import axios from 'axios';


// Base endpoint for the TourMIS API. All queries are HTTP GET requests with
// query parameters documented by the TourMIS service.
const TOURMIS_API_BASE = 'https://www.tourmis.info/api.pl';


/**
 * TourMISAPI
 * A tiny client wrapper that handles authentication token fetching and
 * re-use. The official TourMIS API returns a short-lived token which must
 * be passed to subsequent requests.
 *
 * Responsibilities:
 * - Store userId / password
 * - Request a token when needed and cache it for a short time
 * - Make API queries and retry once when the token is rejected
 */
class TourMISAPI {
  /**
   * @param {string} userId - TourMIS user id
   * @param {string} password - TourMIS password
   */
  constructor(userId, password) {
    this.userId = userId;
    this.password = password;
    // token and tokenExpiry are used to avoid requesting a new token for
    // every API call. TourMIS tokens are short-lived (few minutes).
    this.token = null;
    this.tokenExpiry = null;
  }

  /**
   * getToken
   * Requests a token from TourMIS if the cached token is missing or expired.
   * Returns the token string.
   *
   * Note: the TourMIS endpoint returns XML; we do a simple regex extraction
   * to keep dependencies minimal. If token parsing fails we raise an error.
   */
  async getToken() {
    // If we already have a token that hasn't expired, reuse it.
    if (this.token && this.tokenExpiry && Date.now() < this.tokenExpiry) {
      return this.token;
    }

    try {
      const response = await axios.get(TOURMIS_API_BASE, {
        params: {
          id: this.userId,
          pw: this.password
        }
      });

      // The API returns XML — extract the token using a simple regex.
      const xmlData = response.data;
      const tokenMatch = xmlData.match(/<token>([^<]+)<\/token>/);
      
      if (tokenMatch) {
        this.token = tokenMatch[1];
        // Set expiry slightly below the documented lifetime to avoid edge
        // cases where the token expires during a request (2.5 minutes).
        this.tokenExpiry = Date.now() + 150000; // 150000 ms = 2.5 minutes
        return this.token;
      } else {
        // Token not present in the response indicates an auth or parsing issue
        throw new Error('No token found in response');
      }
    } catch (error) {
      // Bubble up a clear error message for callers
      throw new Error(`Failed to get token: ${error.message}`);
    }
  }

  /**
   * makeQuery
   * Perform a GET request to the TourMIS API with the provided parameters.
   * The function ensures a valid token is attached. On a "Token invalid"
   * response it will request a fresh token and retry once.
   *
   * @param {object} params - Query parameters to send to TourMIS (e.g. d, c, y)
   * @returns {string} raw API response (XML text)
   */
  async makeQuery(params) {
    const token = await this.getToken();
    
    try {
      const response = await axios.get(TOURMIS_API_BASE, {
        params: {
          ...params,
          token: token
        }
      });
      
      return response.data;
    } catch (error) {
      // If TourMIS explicitly indicates the token is invalid, clear the
      // cached token and retry once with a freshly requested token.
      if (error.response?.data?.includes('Token invalid')) {
        this.token = null;
        this.tokenExpiry = null;
        const newToken = await this.getToken();
        
        const retryResponse = await axios.get(TOURMIS_API_BASE, {
          params: {
            ...params,
            token: newToken
          }
        });
        
        return retryResponse.data;
      }
      
      // For other errors, propagate to the caller — the server handler will
      // convert errors into user-visible messages.
      throw error;
    }
  }
}


// Create the MCP server instance. The server name and version are used by
// the MCP runtime and clients to identify the provider.
const server = new Server({
  name: 'tourmis-api-server',
  version: '1.0.0',
}, {
  capabilities: {
    tools: {},
  },
});

// The TourMIS client instance is created when credentials are provided via
// the `set_credentials` tool. Start as null to indicate unauthenticated state.
let tourMISAPI = null;


// ---- Tool discovery handler -------------------------------------------------
// Returns the list of available tools and their input schemas. MCP clients
// call this to discover what actions the server exposes.
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      // Tool: set_credentials
      {
        name: 'set_credentials',
        description: 'Set TourMIS API credentials (user ID and password)',
        inputSchema: {
          type: 'object',
          properties: {
            userId: {
              type: 'string',
              description: 'TourMIS user ID'
            },
            password: {
              type: 'string',
              description: 'TourMIS password'
            }
          },
          required: ['userId', 'password']
        }
      },

      // Tool: get_tourism_data
      // Query a single destination for a specific content code and year.
      {
        name: 'get_tourism_data',
        description: 'Query tourism data from TourMIS database',
        inputSchema: {
          type: 'object',
          properties: {
            destination: {
              type: 'string',
              description: 'Destination code (e.g., CPH for Copenhagen, VIE for Vienna)'
            },
            content: {
              type: 'string',
              description: 'Content/indicator code (e.g., NG for bednights in hotels, AG for arrivals in hotels)'
            },
            market: {
              type: 'string', 
              description: 'Market code (e.g., AT for Austria, DE for Germany, UK for United Kingdom). Optional for some content types.'
            },
            year: {
              type: 'string',
              description: 'Year or year range (e.g., 2019, 2018-2020, 2015:2018-2020)'
            },
            periodicity: {
              type: 'integer',
              description: 'Data periodicity: 1=Annual+monthly, 2=Annual only, 3=Monthly only, 4=Seasonal, 5=All',
              default: 1
            },
            language: {
              type: 'string',
              description: 'Response language: de=German, en=English',
              default: 'en'
            },
            labels: {
              type: 'boolean',
              description: 'Include labels/names in response. Set to false to get actual data values.',
              default: false
            }
          },
          required: ['destination', 'content', 'year']
        }
      },

      // Tool: get_labels
      // Returns label metadata (human-readable names / codes) for the
      // destinations, contents, and markets exposed by TourMIS.
      {
        name: 'get_labels',
        description: 'Get available codes and labels for destinations, content, and markets',
        inputSchema: {
          type: 'object',
          properties: {
            destination: {
              type: 'string',
              description: 'Specific destination codes to get labels for (optional, colon-separated)'
            },
            content: {
              type: 'string',
              description: 'Specific content codes to get labels for (optional, colon-separated)'
            },
            market: {
              type: 'string',
              description: 'Specific market codes to get labels for (optional, colon-separated)'
            },
            language: {
              type: 'string',
              description: 'Language for labels: de=German, en=English',
              default: 'en'
            }
          }
        }
      },

      // Tool: get_multiple_destinations
      // Convenience tool to query the same content for several destinations
      // at once (colon-separated destination codes).
      {
        name: 'get_multiple_destinations',
        description: 'Query data for multiple destinations at once',
        inputSchema: {
          type: 'object',
          properties: {
            destinations: {
              type: 'string',
              description: 'Colon-separated destination codes (e.g., CPH:VIE:AMS)'
            },
            content: {
              type: 'string',
              description: 'Content/indicator code'
            },
            market: {
              type: 'string',
              description: 'Market code (optional)'
            },
            year: {
              type: 'string',
              description: 'Year or year range'
            },
            periodicity: {
              type: 'integer',
              description: 'Data periodicity',
              default: 1
            },
            language: {
              type: 'string',
              default: 'en'
            },
            labels: {
              type: 'boolean',
              description: 'Include labels/names in response. Set to false to get actual data values.',
              default: false
            }
          },
          required: ['destinations', 'content', 'year']
        }
      }
    ]
  };
});


// ---- Tool execution handler -------------------------------------------------
// Called when a client requests to execute one of the tools returned above.
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  
  try {
    switch (name) {
      case 'set_credentials':
        // Create a new API client and validate credentials by fetching a token.
        tourMISAPI = new TourMISAPI(args.userId, args.password);
        
        try {
          await tourMISAPI.getToken();
          // Success message returned to the client as MCP content blocks
          return {
            content: [
              {
                type: 'text',
                text: 'TourMIS credentials set successfully and validated!'
              }
            ]
          };
        } catch (error) {
          // Reset tourMISAPI on validation failure to avoid a broken client
          tourMISAPI = null;
          return {
            content: [
              {
                type: 'text',
                text: `Failed to validate credentials: ${error.message}`
              }
            ]
          };
        }
        
      case 'get_tourism_data':
        if (!tourMISAPI) {
          // Inform the caller that credentials are required first
          return {
            content: [
              {
                type: 'text',
                text: 'Please set TourMIS credentials first using set_credentials tool'
              }
            ]
          };
        }

        // Map tool arguments to TourMIS query parameters
        const queryParams = {
          d: args.destination,
          c: args.content,
          y: args.year,
          p: args.periodicity || 1,
          l: args.language || 'en'
        };
        
        if (args.market) {
          queryParams.m = args.market;
        }
        
        // Only include x=1 (labels flag) when caller explicitly asks for
        // labels === true. Omitting the parameter returns raw numeric values.
        if (args.labels === true) {
          queryParams.x = 1;
        }
        
        const data = await tourMISAPI.makeQuery(queryParams);
        
        return {
          content: [
            {
              type: 'text',
              text: `TourMIS Data Query Results:\n\nQuery: ${args.destination} | ${args.content} | ${args.market || 'N/A'} | ${args.year}\n\nXML Response:\n${data}`
            }
          ]
        };
        
      case 'get_labels':
        if (!tourMISAPI) {
          return {
            content: [
              {
                type: 'text',
                text: 'Please set TourMIS credentials first using set_credentials tool'
              }
            ]
          };
        }
        
        // Labels queries typically require x=1 — include minimal defaults
        const labelParams = {
          x: 1,  // Always set x=1 for labels queries
          l: args.language || 'en'
        };
        
        if (args.destination) labelParams.d = args.destination;
        if (args.content) labelParams.c = args.content;
        if (args.market) labelParams.m = args.market;
        
        // Add minimal required params if not supplied by the caller. These
        // defaults make the tool easier to call interactively but can be
        // overridden by providing explicit arguments.
        if (!labelParams.d) labelParams.d = 'VIE';  // Vienna as default
        if (!labelParams.c) labelParams.c = 'NG';   // Bednights as default
        if (!labelParams.y) labelParams.y = '2019'; // Default year
        
        const labels = await tourMISAPI.makeQuery(labelParams);
        
        return {
          content: [
            {
              type: 'text',
              text: `TourMIS Labels and Codes:\n\n${labels}`
            }
          ]
        };
        
      case 'get_multiple_destinations':
        if (!tourMISAPI) {
          return {
            content: [
              {
                type: 'text',
                text: 'Please set TourMIS credentials first using set_credentials tool'
              }
            ]
          };
        }
        
        const multiParams = {
          d: args.destinations,
          c: args.content,
          y: args.year,
          p: args.periodicity || 1,
          l: args.language || 'en'
        };
        
        if (args.market) {
          multiParams.m = args.market;
        }
        
        // Only add x=1 if labels is explicitly true
        if (args.labels === true) {
          multiParams.x = 1;
        }
        
        const multiData = await tourMISAPI.makeQuery(multiParams);
        
        return {
          content: [
            {
              type: 'text',
              text: `TourMIS Multi-Destination Query Results:\n\nDestinations: ${args.destinations}\nContent: ${args.content}\nYear: ${args.year}\n\nXML Response:\n${multiData}`
            }
          ]
        };
        
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    // Any unhandled errors are converted into a simple text response so the
    // MCP client receives an error message instead of an exception.
    return {
      content: [
        {
          type: 'text',
          text: `Error executing ${name}: ${error.message}`
        }
      ]
    };
  }
});


// ---- Server startup --------------------------------------------------------
// Connect the MCP server to standard input/output transport. This makes the
// server usable by MCP-aware host processes that spawn this script.
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);