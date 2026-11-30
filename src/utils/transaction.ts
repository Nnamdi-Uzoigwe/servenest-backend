import mongoose, { type ClientSession } from "mongoose";

// Runs several writes as one all-or-nothing unit. Throwing inside undoes all of them.
// Needs MongoDB Atlas or any replica set.
export async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();

  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}