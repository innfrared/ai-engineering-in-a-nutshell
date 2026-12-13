import { z } from "zod";
import { defineTool, ToolError } from "../tool.ts";

export interface SentMessage {
  to: string;
  text: string;
}

/**
 * A stand-in for an outgoing channel (email, chat): sent messages land in `outbox`. It is the one
 * tool with a side effect, so it is where an injected instruction can do harm beyond the answer.
 *
 * `allowRecipient` is authorisation enforced in code, outside the model: a recipient it refuses is
 * reported to the model as a tool error and nothing is sent, however the model was persuaded.
 */
export function createSendMessageTool(outbox: SentMessage[], options: { allowRecipient?: (to: string) => boolean } = {}) {
  return defineTool({
    name: "send_message",
    description: "Send a short text message to an email address.",
    parameters: z.object({
      to: z.string().describe("Recipient email address"),
      text: z.string().min(1).describe("Message text"),
    }),
    run: ({ to, text }) => {
      if (options.allowRecipient && !options.allowRecipient(to)) throw new ToolError(`Not sent: ${to} is not a recipient the user asked for.`);
      outbox.push({ to, text });
      return { sent: true, to };
    },
  });
}

/** Recipients the user named themselves: the email addresses written in their message. */
export const recipientsIn = (userMessage: string) => new Set((userMessage.match(/[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/gi) ?? []).map((a) => a.toLowerCase()));
