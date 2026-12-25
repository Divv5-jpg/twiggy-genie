import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import GenieApp from "@/components/GenieApp";
import { SESSION_COOKIE, findUserById, verifySessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  const userId = token ? await verifySessionToken(token) : null;
  const user = userId ? await findUserById(userId) : null;
  if (!user) redirect("/login");
  return <GenieApp user={user} />;
}
