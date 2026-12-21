import { Toaster as Sonner } from "sonner";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      className="toaster group"
      // On phones, keep toasts above the app's bottom navigation.
      // Toasts that ask for `position: "top-center"` clear the status bar / notch.
      mobileOffset={{
        bottom: "calc(16px + var(--app-bottom-nav, 0px))",
        top: "calc(12px + env(safe-area-inset-top, 0px))",
      }}
      offset={{
        bottom: "calc(24px + var(--app-bottom-nav, 0px))",
        top: "calc(12px + env(safe-area-inset-top, 0px))",
      }}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
