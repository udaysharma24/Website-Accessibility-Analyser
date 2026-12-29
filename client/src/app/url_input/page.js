"use client"
import { Suspense } from "react"
import VantaNetBackground from "@/components/VantaNetBackground"
import UrlInputForm from "@/components/UrlInputForm"

export default function Url_input() {
    return (
        <VantaNetBackground>
            <Suspense fallback={<div role="status">Loading your session…</div>}>
                <UrlInputForm />
            </Suspense>
        </VantaNetBackground>
    );
}