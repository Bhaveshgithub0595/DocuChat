import { UploadIcon } from "@/components/ui/icons";

// Upload isn't connected to the backend yet, so the control is shown disabled and says so.
export function UploadDropzone() {
  return (
    <section
      aria-labelledby="upload-title"
      className="rounded-xl border-2 border-dashed border-slate-300 bg-white p-8 text-center"
    >
      <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-500">
        <UploadIcon className="h-6 w-6" />
      </div>
      <h2 id="upload-title" className="text-base font-semibold text-slate-900">
        Upload a document
      </h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
        PDF, Word or Excel files. Your documents are private and only visible to you.
      </p>
      <input type="file" disabled className="hidden" aria-hidden="true" tabIndex={-1} />
      <div className="mt-4">
        <button
          disabled
          className="inline-flex cursor-not-allowed items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white opacity-50"
        >
          <UploadIcon className="h-4 w-4" />
          Choose file
        </button>
      </div>
      <p className="mt-3 inline-flex items-center rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-200">
        Uploading is not available yet. It is the next feature we are building.
      </p>
    </section>
  );
}
