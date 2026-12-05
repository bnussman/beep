import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Banners } from "../../components/Banners";
import { Footer } from "../../components/Footer";

export const Route = createFileRoute("/(public)")({
  component: PublicLayout,
});

function PublicLayout() {
  return (
    <>
      <main className="flex flex-col gap-4 min-h-screen max-w-7xl mx-auto pb-4 pt-20 px-4">
        <Banners />
        <Outlet />
      </main>
      <Footer />
    </>
  );
}
