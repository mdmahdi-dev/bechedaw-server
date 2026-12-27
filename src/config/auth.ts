
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { client, getDB } from "./database.js";

const secret = process.env.BETTER_AUTH_SECRET;
const baseURL = process.env.BETTER_AUTH_URL;

if (!secret) {
  throw new Error("BETTER_AUTH_SECRET is missing from environment variables.");
}

if (!baseURL) {
  throw new Error("BETTER_AUTH_URL is missing from environment variables.");
}

export const auth = betterAuth({
  database: mongodbAdapter(getDB(), {
    client,
  }),

  secret,

  baseURL,

  trustedOrigins: ["http://localhost:3000"],

  emailAndPassword: {
    enabled: true,
  },

  user: {
    additionalFields: {
      role: {
        type: ["buyer", "seller", "admin"],
        required: false,
        defaultValue: "buyer",
        input: false,
      },
    },
  },
});
