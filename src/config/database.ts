
import { MongoClient, Db } from "mongodb";

const uri = process.env.MONGODB_URI;
const dbName = process.env.DB_NAME;

if (!uri) {
  throw new Error("MONGODB_URI is missing from environment variables.");
}

if (!dbName) {
  throw new Error("DB_NAME is missing from environment variables.");
}

export const client = new MongoClient(uri);

let database: Db;

export async function connectDB(): Promise<Db> {
  if (database) {
    return database;
  }

  await client.connect();
  await client.db("admin").command({ ping: 1 });

  database = client.db(dbName);

  console.log(`MongoDB connected: ${dbName}`);

  return database;
}

export function getDB(): Db {
  if (!database) {
    throw new Error("Database is not connected yet.");
  }

  return database;
}
