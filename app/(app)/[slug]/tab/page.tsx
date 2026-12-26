import { TabDashboard } from "@/components/tab/TabDashboard";

export default async function TabPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <TabDashboard slug={slug} />;
}
