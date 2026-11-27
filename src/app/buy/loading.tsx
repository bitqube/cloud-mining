import { PageLoading } from "@/components/page-loading";

// Getting a price checks live availability, which can take a few seconds.
export default function Loading() {
  return <PageLoading label="Checking what is available right now…" />;
}
