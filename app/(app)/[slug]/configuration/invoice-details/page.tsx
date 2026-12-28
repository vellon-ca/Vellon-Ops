import { BackLink } from "@/components/configuration/BackLink";
import { ConfigurationForm } from "@/components/configuration/ConfigurationForm";

export default async function InvoiceDetailsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <div>
      <BackLink slug={slug} />
      <ConfigurationForm />
    </div>
  );
}
