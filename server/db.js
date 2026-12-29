import dotenv from "dotenv";
import {Pool} from "pg"
import path from "path";
import { fileURLToPath } from "url";
import { createDatabaseConfig } from "./databaseConfig.js";

const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(serverDirectory, ".env") });

const isProduction = process.env.NODE_ENV === "production"
if (!process.env.DB_URL) {
    throw new Error("DB_URL must be configured before the server can start.");
}

const pool = new Pool(createDatabaseConfig(process.env.DB_URL, isProduction));

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
});

async function conn(){
    try
    {
        await pool.query("SELECT 1")
        console.log("Connected to PostgreSQL using async/await")
    }
    catch(error)
    {
        console.error("PostgreSQL connection check failed:", error)
    }
}

conn()
export default pool