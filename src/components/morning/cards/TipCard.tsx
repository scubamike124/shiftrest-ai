import { CoachTipCard } from "@/components/CoachTipCard";
import { useSession } from "@/hooks/use-session";

export function TipCard({ signedIn }: { signedIn: boolean }) {
  const { session } = useSession();
  return <CoachTipCard signedIn={signedIn} userId={session?.user?.id ?? null} />;
}
