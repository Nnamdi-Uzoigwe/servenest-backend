import fs from "fs";
import path from "path";
import { v2 as cloudinary } from "cloudinary";
import { connectDB, disconnectDB } from "@/config/db";
import { env } from "@/config/env";
// Importing this file sets Cloudinary up with the keys from .env
import "@/services/cloudinary.service";
import { ServiceCategory } from "@/modules/catalog/category.model";
import { Service } from "@/modules/catalog/service.model";

const ROOT = path.resolve(process.cwd(), "seed-images");
const EXTENSIONS = ["jpg", "jpeg", "png", "webp"];

function findFile(dir: string, slug: string): string | null {
  for (const ext of EXTENSIONS) {
    const file = path.join(dir, `${slug}.${ext}`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

async function upload(file: string, publicId: string) {
  const result = await cloudinary.uploader.upload(file, {
    folder: "servenest/service-images/seed",
    public_id: publicId,
    overwrite: true,
    invalidate: true,
    resource_type: "image",
  });
  return { url: result.secure_url, publicId: result.public_id };
}

async function main() {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new Error("Cloudinary is not configured in .env");
  }
  if (!fs.existsSync(ROOT)) {
    throw new Error(`Create the folder first: ${ROOT}`);
  }

  await connectDB();

  const missing: string[] = [];
  let categoriesDone = 0;
  let servicesDone = 0;

  for (const category of await ServiceCategory.find().select("slug name")) {
    const file = findFile(ROOT, category.slug);
    if (!file) {
      missing.push(`${category.slug}.jpg`);
      continue;
    }

    try {
      const image = await upload(file, `category-${category.slug}`);
      await ServiceCategory.updateOne({ _id: category._id }, { $set: { image } });
      categoriesDone++;
      console.log(`Category: ${category.name}`);
    } catch (err) {
      console.error(`Could not upload ${category.slug}:`, err instanceof Error ? err.message : err);
    }
  }

  const serviceDir = path.join(ROOT, "services");
  if (fs.existsSync(serviceDir)) {
    for (const service of await Service.find().select("slug name")) {
      const file = findFile(serviceDir, service.slug);
      if (!file) continue;

      try {
        const image = await upload(file, `service-${service.slug}`);
        await Service.updateOne({ _id: service._id }, { $set: { image } });
        servicesDone++;
        console.log(`Service: ${service.name}`);
      } catch (err) {
        console.error(`Could not upload ${service.slug}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  console.log(`\nDone. ${categoriesDone} category images and ${servicesDone} service images attached.`);
  if (missing.length > 0) console.log(`Still missing: ${missing.join(", ")}`);
}

main()
  .catch((err) => {
    console.error("Failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB();
  });